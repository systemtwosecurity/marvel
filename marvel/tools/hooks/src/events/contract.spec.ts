import {
  CORRECTION_TEXT_MAX_LENGTH,
  DETAIL_MAX_LENGTH,
  INCONCLUSIVE_REASONS,
  INJECTION_TRIGGERS,
  LAUNCH_FAILURES,
  MCP_STOP_REASONS,
  SEARCH_QUERY_MAX_LENGTH,
  validateEvent,
} from './contract';
import { SEARCH_LIMITS } from '../lib/lesson-ranking';

const validStop = {
  rule: 'pre-push/typecheck',
  gate: 'push',
  resolution: 'refused',
  author_known: false,
  agent: 'none',
  repo_commit: 'abc1234def56',
  schema_version: 1,
  $geoip_disable: true,
};

function errorsFor(properties: Record<string, unknown>): string[] {
  const result = validateEvent({ event: 'marvel_stop', properties });
  return result.ok ? [] : result.errors;
}

describe('validateEvent', () => {
  it('accepts a stop that carries only the required fields', () => {
    expect(validateEvent({ event: 'marvel_stop', properties: validStop })).toEqual({
      ok: true,
      event: { event: 'marvel_stop', properties: validStop },
    });
  });

  it('accepts the optional fields at their limits', () => {
    expect(
      errorsFor({
        ...validStop,
        detail: 'd'.repeat(DETAIL_MAX_LENGTH),
        scrub_replacements: 1,
        author: 'octo-cat',
        author_known: true,
      }),
    ).toEqual([]);
  });

  it.each([
    [{ author_known: true }, 'no author'],
    [{ author_known: 'false' }, 'a text flag'],
    [{ author: 'octo-cat', author_known: false }, 'an author marked unknown'],
    [{ author: 'dev@example.com', author_known: true }, 'an email address as the author'],
    [{ author: 42, author_known: true }, 'a number as the author'],
  ])('rejects %p (%s), naming the author field alone', (overrides, _case) => {
    const errors = errorsFor({ ...validStop, ...overrides });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('author');
  });

  it.each([
    'rule',
    'gate',
    'resolution',
    'author_known',
    'agent',
    'repo_commit',
    'schema_version',
    '$geoip_disable',
  ])(
    'rejects a stop with no %s, naming that field alone',
    (field) => {
      const { [field]: _removed, ...rest } = validStop as Record<string, unknown>;
      const errors = errorsFor(rest);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(field);
    },
  );

  it.each([
    ['rule', 7],
    ['rule', 'has spaces in it'],
    ['gate', 'merge'],
    ['resolution', 'ignored'],
    ['agent', 'cursor'],
    ['repo_commit', 'not-a-sha'],
    ['schema_version', '1'],
    ['schema_version', 2],
    ['$geoip_disable', false],
    ['detail', 12],
    ['detail', 'd'.repeat(DETAIL_MAX_LENGTH + 1)],
    ['scrub_replacements', 0],
    ['scrub_replacements', '2'],
  ])('rejects %s = %p, naming that field alone', (field, value) => {
    const errors = errorsFor({ ...validStop, [field]: value });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(field);
  });

  it('rejects a property the contract does not define', () => {
    expect(errorsFor({ ...validStop, email: 'dev@example.com' })).toEqual([
      'unknown property: email',
    ]);
  });

  it('rejects an event name the contract does not define', () => {
    expect(validateEvent({ event: 'marvel_unknown', properties: validStop })).toEqual({
      ok: false,
      errors: ['unknown event: marvel_unknown'],
    });
  });

  describe('a lesson injection', () => {
    const validInjection = {
      lesson_id: '0a1b2c3d',
      pack: 'claude-code',
      trigger: 'command',
      author_known: false,
      agent: 'claude-code',
      repo_commit: 'abc1234def56',
      schema_version: 1,
      $geoip_disable: true,
    };
    const injectionErrors = (properties: Record<string, unknown>): string[] => {
      const result = validateEvent({ event: 'marvel_lesson_injected', properties });
      return result.ok ? [] : result.errors;
    };

    it.each(INJECTION_TRIGGERS)('accepts the trigger kind %s', (trigger) => {
      expect(injectionErrors({ ...validInjection, trigger })).toEqual([]);
    });

    it.each([
      ['lesson_id', 'Name every loop variable', 'lesson_id must be a lesson id'],
      ['pack', 'Claude Code', 'pack must be a pack name'],
      ['trigger', 'prompt', 'trigger must be one of path, command, content, failure'],
      ['repo_commit', 'HEAD', 'repo_commit must be a commit SHA'],
      ['agent', 'cursor', 'agent must be one of bugfix-agent, claude-code, codex, none'],
    ])('rejects a %s that is not one', (field, value, error) => {
      expect(injectionErrors({ ...validInjection, [field]: value })).toEqual([error]);
    });

    it('rejects free text riding along as an extra property', () => {
      expect(injectionErrors({ ...validInjection, command: 'gh pr create --base feat/x' })).toEqual([
        'unknown property: command',
      ]);
    });
  });

  const envelope = {
    author_known: false,
    agent: 'claude-code',
    repo_commit: 'abc1234def56',
    schema_version: 1,
    $geoip_disable: true,
  };
  const errorsOf = (event: string, properties: Record<string, unknown>): string[] => {
    const result = validateEvent({ event, properties });
    return result.ok ? [] : result.errors;
  };

  describe('a correction', () => {
    const validCorrection = { text: 'No, use the shared client', ...envelope };

    it('accepts text alone, and every optional field at its limit', () => {
      expect(errorsOf('marvel_correction', validCorrection)).toEqual([]);
      expect(
        errorsOf('marvel_correction', {
          ...validCorrection,
          text: 't'.repeat(CORRECTION_TEXT_MAX_LENGTH),
          text_truncated: true,
          category: 'testing',
          skill: 'marvel-build',
          stage: 'build',
          model: 'claude-opus-4-5[1m]',
        }),
      ).toEqual([]);
    });

    it.each([
      ['text', '', 'text must be text of at most 10240 characters'],
      [
        'text',
        't'.repeat(CORRECTION_TEXT_MAX_LENGTH + 1),
        'text must be text of at most 10240 characters',
      ],
      ['text_truncated', false, 'text_truncated must be true when present'],
      ['category', 'API development', 'category must be a pack name'],
      ['skill', '/marvel build', 'skill must be a skill name'],
      ['stage', 'in the build stage', 'stage must be a short id'],
      ['model', 'the big one', 'model must be a model id'],
      ['transcript_path', '/tmp/transcript', 'unknown property: transcript_path'],
    ])('rejects a %s of %p', (field, value, error) => {
      expect(errorsOf('marvel_correction', { ...validCorrection, [field]: value })).toEqual([
        error,
      ]);
    });
  });

  describe('a scrub', () => {
    const validScrub = {
      source: 'correction',
      replacements: 3,
      kinds: { gh_token: 2, private_key: 1 },
      ...envelope,
    };

    it('accepts counts by kind that add up to the total', () => {
      expect(errorsOf('marvel_scrub', validScrub)).toEqual([]);
    });

    it.each([
      [{ source: 'transcript' }, 'source must be one of correction, search'],
      [{ replacements: 0 }, 'replacements must be a positive whole number'],
      [{ replacements: 4 }, 'kinds must add up to replacements'],
      [{ kinds: {} }, 'kinds must map scrubber kinds to positive whole numbers'],
      [
        { kinds: { 'ghp_a1B2c3D4a1B2c3D4a1B2': 3 } },
        'kinds must map scrubber kinds to positive whole numbers',
      ],
      [{ kinds: { gh_token: '3' } }, 'kinds must map scrubber kinds to positive whole numbers'],
      [{ text: 'the text around the secret' }, 'unknown property: text'],
    ])('rejects %p', (overrides, error) => {
      expect(errorsOf('marvel_scrub', { ...validScrub, ...overrides })).toEqual([error]);
    });
  });

  describe('a pack change', () => {
    const validChange = { source: 'reflect', target_kind: 'pack', target: 'testing', ...envelope };

    it.each([
      ['reflect', 'pack', 'testing'],
      ['teach', 'skill', 'marvel-build'],
    ])('accepts %s changing the %s %s', (source, kind, target) => {
      expect(errorsOf('marvel_pack_changed', { ...envelope, source, target_kind: kind, target })).toEqual(
        [],
      );
    });

    it.each([
      ['source', 'promote', 'source must be one of reflect, teach'],
      ['target_kind', 'lesson', 'target_kind must be one of pack, skill'],
      ['target', 'Keep routes thin', 'target must be a pack or skill name'],
      ['title', 'Keep routes thin', 'unknown property: title'],
    ])('rejects a %s of %p', (field, value, error) => {
      expect(errorsOf('marvel_pack_changed', { ...validChange, [field]: value })).toEqual([error]);
    });
  });

  describe('a review disposition', () => {
    const validDisposition = {
      repo: 'acme/widgets',
      pr: 12,
      finding_comment_id: 1000000001,
      reply_comment_id: 1000000002,
      bot: 'github-actions[bot]',
      severity: 'high',
      disposition: 'declined',
      reason: 'unobserved',
      replier: 'octo-cat',
      from_marker: true,
      ...envelope,
    };

    it('accepts a reply with every field, and one without a reason', () => {
      expect(errorsOf('marvel_review_disposition', validDisposition)).toEqual([]);
      const { reason: _reason, ...withoutReason } = validDisposition;
      expect(errorsOf('marvel_review_disposition', { ...withoutReason, from_marker: false })).toEqual([]);
    });

    it.each([
      ['repo', 'widgets', 'repo must be owner/name'],
      ['pr', 0, 'pr must be a positive whole number'],
      ['finding_comment_id', '1000000001', 'finding_comment_id must be a positive whole number'],
      ['reply_comment_id', 1.5, 'reply_comment_id must be a positive whole number'],
      ['bot', 'claude bot', 'bot must be a GitHub login'],
      ['severity', 'critical', 'severity must be one of high, medium, low, unknown'],
      ['disposition', 'wontfix', 'disposition must be one of fixed, fixed-elsewhere, refuted, declined, ticketed, preexisting, accepted-risk, unclassified'],
      ['reason', 'busy', 'reason must be one of stack, deploy-order, intended, unobserved, external, unreachable'],
      ['replier', 'not a login', "replier must be a person's GitHub login"],
      ['replier', 'claude[bot]', "replier must be a person's GitHub login"],
      ['from_marker', 'yes', 'from_marker must be true or false'],
      ['body', 'Fixed in abc.', 'unknown property: body'],
    ])('rejects a %s of %p', (field, value, error) => {
      expect(errorsOf('marvel_review_disposition', { ...validDisposition, [field]: value })).toEqual([error]);
    });
  });

  const serverId = '0b7f3c2e-5d1a-4c3b-9e8f-1a2b3c4d5e6f';

  describe('a lesson search', () => {
    const validSearch = {
      server_id: serverId,
      mode: 'query',
      path_given: false,
      pack_given: false,
      matched: 3,
      returned: 2,
      dropped: 1,
      lesson_ids: ['3fa2c1d4', '0badc0de'],
      duration_ms: 27,
      ...envelope,
    };

    it('accepts a search without query text or a reason, and one with both at their limits', () => {
      expect(errorsOf('marvel_lesson_searched', validSearch)).toEqual([]);
      expect(
        errorsOf('marvel_lesson_searched', {
          ...validSearch,
          query: 'q'.repeat(SEARCH_QUERY_MAX_LENGTH),
          inconclusive_reason: 'corpus_unavailable',
          lesson_ids: [],
        }),
      ).toEqual([]);
    });

    it.each([
      ['server_id', 'session-1', 'server_id must be a UUID'],
      ['mode', 'keyword', 'mode must be one of query, id, surface'],
      ['query', '', `query must be text of at most ${SEARCH_QUERY_MAX_LENGTH} characters`],
      [
        'query',
        'q'.repeat(SEARCH_QUERY_MAX_LENGTH + 1),
        `query must be text of at most ${SEARCH_QUERY_MAX_LENGTH} characters`,
      ],
      ['path_given', 'yes', 'path_given must be true or false'],
      ['pack_given', 1, 'pack_given must be true or false'],
      ['matched', -1, 'matched must be a whole number of at least 0'],
      ['returned', 1.5, 'returned must be a whole number of at least 0'],
      ['dropped', '0', 'dropped must be a whole number of at least 0'],
      ['duration_ms', -3, 'duration_ms must be a whole number of at least 0'],
      [
        'lesson_ids',
        ['testing::Name every loop variable'],
        'lesson_ids must be a list of lesson ids',
      ],
      ['lesson_ids', 'nope', 'lesson_ids must be a list of lesson ids'],
      [
        'inconclusive_reason',
        'broken',
        `inconclusive_reason must be one of ${INCONCLUSIVE_REASONS.join(', ')}`,
      ],
      ['path', 'marvel/tools/hooks/src/mcp/server.ts', 'unknown property: path'],
    ])('rejects a %s of %p', (field, value, error) => {
      expect(errorsOf('marvel_lesson_searched', { ...validSearch, [field]: value })).toEqual([
        error,
      ]);
    });

    it('accepts as many lesson ids as a search can return, and no more', () => {
      const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => i.toString(16).padStart(8, '0'));
      expect(errorsOf('marvel_lesson_searched', { ...validSearch, lesson_ids: ids(SEARCH_LIMITS.MAX) })).toEqual([]);
      expect(errorsOf('marvel_lesson_searched', { ...validSearch, lesson_ids: ids(SEARCH_LIMITS.MAX + 1) })).toEqual([
        'lesson_ids must be a list of lesson ids',
      ]);
    });
  });

  describe('an MCP server start', () => {
    const validStart = { server_id: serverId, built: false, ready_ms: 180, ...envelope };

    it('accepts a start with no build, and one that built after a failed launch', () => {
      expect(errorsOf('marvel_mcp_started', validStart)).toEqual([]);
      expect(
        errorsOf('marvel_mcp_started', {
          ...validStart,
          built: true,
          build_reason: 'missing',
          build_seconds: 4,
          prior_launch_failure: 'build_failed',
          prior_launch_failed_at: 1_765_735_200,
        }),
      ).toEqual([]);
    });

    it.each([
      [{ built: 'no' }, 'built must be true or false'],
      [
        { built: true },
        'build_reason and build_seconds must be present exactly when built is true',
      ],
      [
        { build_reason: 'missing', build_seconds: 2 },
        'build_reason and build_seconds must be present exactly when built is true',
      ],
      [
        { built: true, build_reason: 'old', build_seconds: 2 },
        'build_reason must be one of missing, stale',
      ],
      [
        { built: true, build_reason: 'stale', build_seconds: -1 },
        'build_seconds must be a whole number of at least 0',
      ],
      [{ ready_ms: 1.5 }, 'ready_ms must be a whole number of at least 0'],
      [
        { prior_launch_failure: 'crashed', prior_launch_failed_at: 1 },
        `prior_launch_failure must be one of ${LAUNCH_FAILURES.join(', ')}`,
      ],
      [
        { prior_launch_failure: 'build_failed' },
        'prior_launch_failure and prior_launch_failed_at must be present together',
      ],
      [
        { prior_launch_failure: 'build_failed', prior_launch_failed_at: 0 },
        'prior_launch_failed_at must be a positive whole number',
      ],
    ])('rejects %p', (overrides, error) => {
      expect(errorsOf('marvel_mcp_started', { ...validStart, ...overrides })).toEqual([error]);
    });
  });

  describe('an MCP server stop', () => {
    const validStop = {
      server_id: serverId,
      reason: 'stdin_closed',
      uptime_s: 3600,
      calls: 4,
      ...envelope,
    };

    it.each([...MCP_STOP_REASONS])('accepts a stop for %s', (reason) => {
      expect(errorsOf('marvel_mcp_stopped', { ...validStop, reason })).toEqual([]);
    });

    it.each([
      ['reason', 'crash', `reason must be one of ${MCP_STOP_REASONS.join(', ')}`],
      ['uptime_s', -1, 'uptime_s must be a whole number of at least 0'],
      ['calls', 2.5, 'calls must be a whole number of at least 0'],
      ['server_id', undefined, 'server_id must be a UUID'],
    ])('rejects a %s of %p', (field, value, error) => {
      expect(errorsOf('marvel_mcp_stopped', { ...validStop, [field]: value })).toEqual([error]);
    });
  });
});
