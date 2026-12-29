import { buildProposals, renderSummary, type PackChangeEvent, type StopEvent } from './group';

const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);
const WINDOW = { from: '2026-12-03T06:00:00.000Z', to: '2026-12-10T06:00:00.000Z' };

function stop(overrides: Partial<StopEvent>): StopEvent {
  return {
    timestamp: '2026-12-08T10:00:00Z',
    person: 'alice',
    rule: 'pre-push/typecheck',
    gate: 'push',
    agent: 'claude-code',
    resolution: 'refused',
    ...overrides,
  };
}

function packChange(overrides: Partial<PackChangeEvent>): PackChangeEvent {
  return {
    timestamp: '2026-12-09T10:00:00Z',
    person: 'carol',
    source: 'reflect',
    targetKind: 'pack',
    target: 'typecheck',
    rule: 'pre-push/typecheck',
    ...overrides,
  };
}

function keysOf(groups: { rule: string; gate: string }[]): string[] {
  return groups.map(({ rule, gate }) => `${rule} ${gate}`);
}

describe('buildProposals', () => {
  it('groups stops by rule and gate, and proposes only a group more than one person hit', () => {
    const result = buildProposals(
      {
        stops: [
          stop({ person: 'alice' }),
          stop({ person: 'bob' }),
          stop({ person: 'alice', timestamp: '2026-12-09T10:00:00Z' }),
          stop({ person: 'alice', gate: 'ci' }),
          stop({ person: 'alice', rule: 'pre-push/lint' }),
          stop({ person: 'alice', rule: 'pre-push/lint', timestamp: '2026-12-09T11:00:00Z' }),
        ],
        packChanges: [],
        skipped: 0,
      },
      WINDOW,
    );

    expect(keysOf(result.proposals)).toEqual(['pre-push/typecheck push']);
    expect(result.proposals[0]).toMatchObject({ stopCount: 3, people: ['alice', 'bob'] });
    expect(result.proposals[0].stops).toHaveLength(3);
    expect(keysOf(result.notQualifying).sort()).toEqual(['pre-push/lint push', 'pre-push/typecheck ci']);
  });

  it('does not count the bug-fix agent as a person', () => {
    const result = buildProposals(
      {
        stops: [
          stop({ person: 'alice' }),
          stop({ person: 'shop-bugfix', agent: 'bugfix-agent' }),
          stop({ person: 'shop-bugfix', agent: 'bugfix-agent', timestamp: '2026-12-09T09:00:00Z' }),
          stop({ rule: 'pre-push/lint', person: 'alice' }),
          stop({ rule: 'pre-push/lint', person: 'bob' }),
          stop({ rule: 'pre-push/lint', person: 'alice', agent: 'bugfix-agent' }),
        ],
        packChanges: [],
        skipped: 0,
      },
      WINDOW,
    );

    expect(keysOf(result.proposals)).toEqual(['pre-push/lint push']);
    expect(result.proposals[0]).toMatchObject({ people: ['alice', 'bob'], bugfixAgentStops: 1, stopCount: 3 });
    expect(keysOf(result.notQualifying)).toEqual(['pre-push/typecheck push']);
    expect(result.notQualifying[0]).toMatchObject({ people: ['alice'], bugfixAgentStops: 2 });
  });

  it('does not count a bot as a person, and keeps its stops in the group', () => {
    const result = buildProposals(
      {
        stops: [
          stop({ person: 'alice' }),
          stop({ person: 'deps-bot[bot]', agent: 'none' }),
          stop({ person: 'github-actions[bot]', agent: 'none' }),
        ],
        packChanges: [],
        skipped: 0,
      },
      WINDOW,
    );

    expect(result.proposals).toEqual([]);
    expect(result.notQualifying[0]).toMatchObject({ people: ['alice'], stopCount: 3 });
  });

  it('lists a group handled through reflect or teach as handled, not as a proposal', () => {
    const stops = [stop({ person: 'alice' }), stop({ person: 'bob' })];
    const lint = [stop({ rule: 'ci/lint', gate: 'ci' }), stop({ rule: 'ci/lint', gate: 'ci', person: 'bob' })];

    const result = buildProposals(
      {
        stops: [...stops, ...lint],
        packChanges: [packChange({ source: 'teach', target: 'typecheck' })],
        skipped: 0,
      },
      WINDOW,
    );

    expect(keysOf(result.proposals)).toEqual(['ci/lint ci']);
    expect(keysOf(result.handled)).toEqual(['pre-push/typecheck push']);
    expect(result.handled[0].handledBy).toEqual([
      { source: 'teach', targetKind: 'pack', target: 'typecheck', timestamp: '2026-12-09T10:00:00Z', person: 'carol' },
    ]);
  });

  it('still proposes a group whose only matching pack change came before its first stop', () => {
    const result = buildProposals(
      {
        stops: [stop({ person: 'alice' }), stop({ person: 'bob' })],
        packChanges: [packChange({ timestamp: '2026-12-04T10:00:00Z' })],
        skipped: 0,
      },
      WINDOW,
    );

    expect(keysOf(result.proposals)).toEqual(['pre-push/typecheck push']);
    expect(result.handled).toEqual([]);
  });

  it('takes a pack change between two stops as handling the group when it came at or after the first stop', () => {
    const stops = [
      stop({ person: 'bob', timestamp: '2026-12-08T10:00:00Z' }),
      stop({ person: 'alice', timestamp: '2026-12-05T10:00:00Z' }),
    ];
    const atFirstStop = buildProposals(
      { stops, packChanges: [packChange({ timestamp: '2026-12-05T10:00:00Z' })], skipped: 0 },
      WINDOW,
    );
    const between = buildProposals(
      { stops, packChanges: [packChange({ timestamp: '2026-12-06T10:00:00Z' })], skipped: 0 },
      WINDOW,
    );
    const justBefore = buildProposals(
      { stops, packChanges: [packChange({ timestamp: '2026-12-05T09:59:59Z' })], skipped: 0 },
      WINDOW,
    );

    expect(keysOf(atFirstStop.handled)).toEqual(['pre-push/typecheck push']);
    expect(keysOf(between.handled)).toEqual(['pre-push/typecheck push']);
    expect(between.handled[0]).toMatchObject({ firstSeen: '2026-12-05T10:00:00Z', lastSeen: '2026-12-08T10:00:00Z' });
    expect(keysOf(justBefore.proposals)).toEqual(['pre-push/typecheck push']);
    expect(justBefore.handled).toEqual([]);
  });

  it('matches a change to a group by the whole rule id it names, never by the pack name', () => {
    const lint = [stop({ rule: 'ci:lint', gate: 'ci' }), stop({ rule: 'ci:lint', gate: 'ci', person: 'bob' })];
    const typecheck = [stop({ person: 'alice' }), stop({ person: 'bob' })];

    const result = buildProposals(
      {
        stops: [...lint, ...typecheck],
        packChanges: [
          packChange({ target: 'testing', rule: 'ci:lint' }),
          packChange({ target: 'lint', rule: 'ci' }),
          packChange({ target: 'typecheck', rule: undefined }),
        ],
        skipped: 0,
      },
      WINDOW,
    );

    expect(keysOf(result.handled)).toEqual(['ci:lint ci']);
    expect(result.handled[0].handledBy.map((h) => h.target)).toEqual(['testing']);
    expect(keysOf(result.proposals)).toEqual(['pre-push/typecheck push']);
  });

  it('takes a skill change that names the rule as handling the group', () => {
    const result = buildProposals(
      {
        stops: [stop({ person: 'alice' }), stop({ person: 'bob' })],
        packChanges: [packChange({ targetKind: 'skill', target: 'marvel-verify' })],
        skipped: 0,
      },
      WINDOW,
    );

    expect(result.proposals).toEqual([]);
    expect(renderSummary(result)).toContain('reflect changed skill `marvel-verify`');
  });

  it('gives an empty proposal list when no group qualifies, and the summary says nothing opens', () => {
    const result = buildProposals(
      { stops: [stop({ person: 'alice' }), stop({ person: 'alice' })], packChanges: [], skipped: 0 },
      WINDOW,
    );

    expect(result.proposals).toEqual([]);
    expect(renderSummary(result)).toContain('No qualifying group this week');
  });

  it('names each proposed and handled group in the summary', () => {
    const result = buildProposals(
      {
        stops: [
          stop({ person: 'alice' }),
          stop({ person: 'bob' }),
          stop({ rule: 'ci/lint', gate: 'ci', person: 'alice' }),
          stop({ rule: 'ci/lint', gate: 'ci', person: 'bob' }),
        ],
        packChanges: [packChange({ target: 'lint', rule: 'ci/lint' })],
        skipped: 2,
      },
      WINDOW,
    );

    const summary = renderSummary(result);
    expect(summary).toContain('| `pre-push/typecheck` | push | 2 | 2 |');
    expect(summary).toContain('`ci/lint` (ci): reflect changed pack `lint`');
    expect(summary).toContain('2 events were left out');
    expect(summary).not.toContain('No qualifying group this week');
    expect(summary).toContain('distinct ids the events were sent with, which nothing verifies');
  });

  it('keeps an @ in event text from mentioning anyone in the summary', () => {
    const result = buildProposals(
      {
        stops: [
          stop({ rule: 'pre-push/@alice', person: 'alice' }),
          stop({ rule: 'pre-push/@alice', person: 'bob' }),
          stop({ rule: 'ci/@bob`x', gate: 'ci', person: 'alice' }),
          stop({ rule: 'ci/@bob`x', gate: 'ci', person: 'bob' }),
        ],
        packChanges: [packChange({ target: '@bob`x', rule: 'ci/@bob`x' })],
        skipped: 0,
      },
      WINDOW,
    );

    const summary = renderSummary(result);
    expect(summary).not.toMatch(/@(alice|bob)/);
    expect(summary).toContain(`\`pre-push/@${ZERO_WIDTH_SPACE}alice\``);
    expect(summary).not.toContain('`x');
  });

  it('keeps event text from adding markdown to the summary, and caps its length', () => {
    const forged = 'pre-push/x\n# Heading ![img](https://e.test/x.png) [link](https://e.test) #12 @name|<b>';
    const long = `ci/${'a'.repeat(400)}`;
    const result = buildProposals(
      {
        stops: [
          stop({ rule: forged, person: 'alice' }),
          stop({ rule: forged, person: 'bob' }),
          stop({ rule: long, gate: 'ci', person: 'alice' }),
          stop({ rule: long, gate: 'ci', person: 'bob' }),
        ],
        packChanges: [],
        skipped: 0,
      },
      WINDOW,
    );

    const summary = renderSummary(result);
    const row = summary.split('\n').find((line) => line.startsWith('| `pre-push/x '));
    expect(row).toBeDefined();
    expect(row).toContain(`#${ZERO_WIDTH_SPACE}12 @${ZERO_WIDTH_SPACE}name/b`);
    expect(row).not.toMatch(/[[\]()!<>]/);
    expect(row?.split('|')).toHaveLength(6);
    expect(summary).not.toContain('\n# Heading');
    expect(summary).not.toContain('#12');
    expect(summary).not.toContain('@name');
    expect(summary).toContain(`\`ci/${'a'.repeat(197)}\``);
    expect(summary).not.toContain('a'.repeat(198));
  });
});

describe('a group stops table', () => {
  const at = (index: number) => new Date(Date.UTC(2026, 11, 4) + index * 60_000).toISOString();
  const rowsOf = (table: string) => table.split('\n').filter((line) => line.startsWith('| 2026-'));

  it('shows the 20 most recent of 123 stops, then counts the rest and the people who hit them, not the bug-fix agent or a bot', () => {
    const personAt = (index: number) => {
      if (index % 50 === 2) return 'deps-bot[bot]';
      return index < 100 ? `p${index % 7}` : 'late';
    };
    const stops = Array.from({ length: 123 }, (_, index) =>
      index % 50 === 1
        ? stop({ timestamp: at(index), person: 'fixer', agent: 'bugfix-agent', detail: `missing ${index}` })
        : stop({ timestamp: at(index), person: personAt(index), detail: `missing ${index}` }),
    );

    const [group] = buildProposals({ stops, packChanges: [], skipped: 0 }, WINDOW).proposals;

    const rows = rowsOf(group.stopsTable);
    expect(rows).toHaveLength(20);
    expect(rows[0]).toContain(at(103));
    expect(rows[19]).toBe(`| ${at(122)} | late | refused |  | \`missing 122\` |`);
    expect(group.stopsTable.split('\n').at(-1)).toBe('and 103 more stops, from 8 people, before these');
    expect(group.stops).toHaveLength(123);
  });

  it('shows every stop of a group under the cap, with no closing count', () => {
    const stops = [stop({ timestamp: at(1), person: 'bob' }), stop({ timestamp: at(0), person: 'alice', detail: 'a|b' })];

    const [group] = buildProposals({ stops, packChanges: [], skipped: 0 }, WINDOW).proposals;

    expect(group.stopsTable.split('\n')).toEqual([
      '| Time | Person | Resolution | Commit | Detail |',
      '| ---- | ------ | ---------- | ------ | ------ |',
      `| ${at(0)} | alice | refused |  | \`a/b\` |`,
      `| ${at(1)} | bob | refused |  |  |`,
    ]);
  });
});
