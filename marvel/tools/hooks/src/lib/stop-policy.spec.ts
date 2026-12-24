/**
 * Stop policy unit tests.
 *
 * MARVEL's Stop hook no longer blocks: the evaluator returns `silent` or
 * `nudge`, never `block`, and that is what these tests pin. The closed list of
 * nudge reasons is the `StopReason` union in `stop-policy.ts`, which the
 * compiler keeps honest; this file deliberately does not restate it.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { evaluateStopConditions } from './stop-policy';

function writeSubagentsJsonl(
  runDir: string,
  entries: Array<{ type: string; timestamp: string; agent_id?: string }>,
): void {
  fs.writeFileSync(
    path.join(runDir, 'subagents.jsonl'),
    entries.map((e) => JSON.stringify(e)).join('\n') + '\n',
  );
}

describe('evaluateStopConditions', () => {
  it('returns silent when there is nothing to observe', () => {
    const decision = evaluateStopConditions({});
    expect(decision.tier).toBe('silent');
    expect(decision.reasons).toEqual([]);
    expect(decision.details).toEqual([]);
  });

  it('emits nudge (never block) when pending-tasks present', () => {
    const decision = evaluateStopConditions({
      pendingTasks: [
        { id: '1', label: 'Wire up the form', status: 'pending' },
        { id: '2', label: 'Add validation', status: 'in_progress' },
      ],
      pendingTasksCounts: {
        total: 2,
        completed: 0,
        pending: 1,
        in_progress: 1,
        cancelled: 0,
        stopped: 0,
      },
      pendingTasksLastActivityAt: new Date().toISOString(),
    });
    expect(decision.tier).toBe('nudge');
    expect(decision.reasons).toContain('pending-tasks');
    expect(decision.details[0]).toMatch(/task\(s\) listed pending/);
  });

  it('suppresses pending-tasks nudge entirely when stale beyond the TTL', () => {
    const longAgo = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString();
    const decision = evaluateStopConditions({
      pendingTasks: [{ id: '1', label: 'Abandoned task', status: 'pending' }],
      pendingTasksLastActivityAt: longAgo,
    });
    expect(decision.tier).toBe('silent');
    expect(decision.reasons).not.toContain('pending-tasks');
  });

  describe('in-flight-subagent (jsonl source)', () => {
    let runDir: string;
    beforeEach(() => {
      runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-stop-policy-'));
    });
    afterEach(() => {
      fs.rmSync(runDir, { recursive: true, force: true });
    });

    it('surfaces as a nudge when subagents.jsonl has a dangling start', () => {
      const recent = new Date().toISOString();
      writeSubagentsJsonl(runDir, [
        { type: 'subagent_start', timestamp: recent, agent_id: 'agent-a' },
      ]);
      const decision = evaluateStopConditions({ runDir });
      expect(decision.tier).toBe('nudge');
      expect(decision.reasons).toContain('in-flight-subagent');
      expect(decision.details[0]).toContain('agent-a');
    });

    it('returns silent when start and stop are paired by agent_id', () => {
      const t = new Date().toISOString();
      writeSubagentsJsonl(runDir, [
        { type: 'subagent_start', timestamp: t, agent_id: 'a' },
        { type: 'subagent_stop', timestamp: t, agent_id: 'a' },
      ]);
      const decision = evaluateStopConditions({ runDir });
      expect(decision.reasons).not.toContain('in-flight-subagent');
    });

    it('returns silent when subagents.jsonl is absent (no runDir)', () => {
      const decision = evaluateStopConditions({});
      expect(decision.reasons).not.toContain('in-flight-subagent');
    });

    it('reports the oldest dangling start when multiple are open', () => {
      const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      const oneMinAgo = new Date(Date.now() - 60 * 1000).toISOString();
      writeSubagentsJsonl(runDir, [
        { type: 'subagent_start', timestamp: tenMinAgo, agent_id: 'agent-old' },
        { type: 'subagent_start', timestamp: oneMinAgo, agent_id: 'agent-new' },
      ]);
      const decision = evaluateStopConditions({ runDir });
      expect(decision.details[0]).toContain('agent-old');
    });
  });
});

describe('pr-size scope nudge', () => {
  const branch = (addedLines: number, name = 'feat/ABC-1234-thing') => ({
    branch: name,
    base: 'origin/main',
    addedLines,
    changedFiles: 9,
  });

  it('stays silent below the threshold', () => {
    const decision = evaluateStopConditions({ branchSize: branch(640) });
    expect(decision.tier).toBe('silent');
  });

  it('nudges once the branch outgrows one change', () => {
    const decision = evaluateStopConditions({ branchSize: branch(1740) });
    expect(decision.tier).toBe('nudge');
    expect(decision.reasons).toContain('pr-size:feat/ABC-1234-thing:1500');
    expect(decision.details[0]).toMatch(/scope-checkpoint\.md/);
  });

  it('fires at exactly the threshold, and not one line below it', () => {
    expect(evaluateStopConditions({ branchSize: branch(1500) }).reasons).toContain(
      'pr-size:feat/ABC-1234-thing:1500',
    );
    expect(evaluateStopConditions({ branchSize: branch(1499) }).tier).toBe('silent');
  });

  it('buckets by threshold multiple so growth re-fires but churn does not', () => {
    // Churn within a bucket keeps the same reason, so dedup suppresses it.
    expect(evaluateStopConditions({ branchSize: branch(2950) }).reasons).toContain(
      'pr-size:feat/ABC-1234-thing:1500',
    );
    // Crossing into the next bucket produces a reason dedup has not seen.
    expect(evaluateStopConditions({ branchSize: branch(3100) }).reasons).toContain(
      'pr-size:feat/ABC-1234-thing:3000',
    );
  });

  it('keys the reason by branch so a second branch in the same run still nudges', () => {
    // The dedup cache is per-run, and one run can cut a new branch per
    // ticket, so a bucket-only reason would let branch one silence branch two.
    const first = evaluateStopConditions({ branchSize: branch(1740, 'feat/first') }).reasons;
    const second = evaluateStopConditions({ branchSize: branch(2900, 'feat/second') }).reasons;
    expect(first).toContain('pr-size:feat/first:1500');
    expect(second).toContain('pr-size:feat/second:1500');
    expect(second).not.toEqual(first);
  });

  it('stays silent when the branch could not be measured', () => {
    expect(evaluateStopConditions({ branchSize: null }).tier).toBe('silent');
  });

  const withThreshold = (value: string, assertions: () => void) => {
    const prior = process.env.MARVEL_PR_SIZE_THRESHOLD;
    process.env.MARVEL_PR_SIZE_THRESHOLD = value;
    try {
      assertions();
    } finally {
      if (prior === undefined) delete process.env.MARVEL_PR_SIZE_THRESHOLD;
      else process.env.MARVEL_PR_SIZE_THRESHOLD = prior;
    }
  };

  it('honors MARVEL_PR_SIZE_THRESHOLD=0 as a kill switch', () => {
    withThreshold('0', () => {
      expect(evaluateStopConditions({ branchSize: branch(9000) }).tier).toBe('silent');
    });
  });

  it('buckets against the configured threshold, not the default', () => {
    withThreshold('500', () => {
      expect(evaluateStopConditions({ branchSize: branch(1240) }).reasons).toContain(
        'pr-size:feat/ABC-1234-thing:1000',
      );
      expect(evaluateStopConditions({ branchSize: branch(640) }).reasons).toContain(
        'pr-size:feat/ABC-1234-thing:500',
      );
    });
  });
});
