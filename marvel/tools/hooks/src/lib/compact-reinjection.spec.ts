/**
 * Tests for compaction re-injection.
 *
 * MARVEL_RUN_DIR is pinned to a temp dir so findRunDir resolves there and the
 * test never reads a real run.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildCompactReinjection } from './compact-reinjection';
import { handleSessionStart } from '../hooks/session-start';
import { buildHookContext } from './logger';
import { loadSeenLessons, markInjection } from './seen-lessons';
import { clearAllRunDirs, rememberRunDir } from './resolve-context';
import { OMITTED_RULES_WARNING, clearPackCache } from '../guardrails/pack-loader';
import { LESSON_FIELD_LIMITS, SESSION_CONTEXT_LIMITS } from '../types/implicit-marvel';

const context = buildHookContext('session-start', {
  session_id: 'test',
  hook_event_name: 'SessionStart',
});

describe('buildCompactReinjection', () => {
  let runDir: string;
  const originalRunDir = process.env.MARVEL_RUN_DIR;
  const originalMarvelRoot = process.env.MARVEL_ROOT;

  beforeEach(() => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-compact-'));
    process.env.MARVEL_RUN_DIR = runDir;
  });

  afterEach(() => {
    clearAllRunDirs();
    if (originalRunDir) process.env.MARVEL_RUN_DIR = originalRunDir;
    else delete process.env.MARVEL_RUN_DIR;
    if (originalMarvelRoot) process.env.MARVEL_ROOT = originalMarvelRoot;
    else delete process.env.MARVEL_ROOT;
    fs.rmSync(runDir, { recursive: true, force: true });
  });

  it('restores only the run owned by the compacted session', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-compact-root-'));
    const marvelRoot = path.join(root, 'marvel');
    const ownerRun = path.join(marvelRoot, 'runs', 'owner');
    const foreignRun = path.join(marvelRoot, 'runs', 'foreign');
    fs.mkdirSync(path.join(marvelRoot, 'packs'), { recursive: true });
    fs.mkdirSync(ownerRun, { recursive: true });
    fs.mkdirSync(foreignRun, { recursive: true });
    fs.writeFileSync(
      path.join(ownerRun, 'run.json'),
      JSON.stringify({ sessionId: 'compact-owner', activePacks: ['testing'] }),
    );
    fs.writeFileSync(
      path.join(foreignRun, 'run.json'),
      JSON.stringify({ sessionId: 'foreign-session', activePacks: ['platform'] }),
    );
    fs.writeFileSync(
      path.join(ownerRun, 'guidance.jsonl'),
      `${JSON.stringify({ type: 'correction', content: 'owner correction' })}\n`,
    );
    fs.writeFileSync(
      path.join(foreignRun, 'guidance.jsonl'),
      `${JSON.stringify({ type: 'correction', content: 'foreign correction' })}\n`,
    );
    const now = Date.now() / 1000;
    fs.utimesSync(path.join(ownerRun, 'run.json'), now - 10, now - 10);
    fs.utimesSync(path.join(foreignRun, 'run.json'), now, now);
    delete process.env.MARVEL_RUN_DIR;
    process.env.MARVEL_ROOT = marvelRoot;
    rememberRunDir('compact-owner', foreignRun);

    const block = await buildCompactReinjection('compact-owner', context);

    expect(block).toContain('owner correction');
    expect(block).not.toContain('foreign correction');

    fs.rmSync(root, { recursive: true, force: true });
  });

  it('restores recent corrections and active packs after compaction', async () => {
    fs.writeFileSync(
      path.join(runDir, 'run.json'),
      JSON.stringify({ runId: 'r', sessionId: 'test', startedAt: '2026-06-30T00:00:00Z', activePacks: ['login-sessions', 'testing'] }),
    );
    fs.writeFileSync(
      path.join(runDir, 'guidance.jsonl'),
      [
        JSON.stringify({ id: '1', timestamp: 't', runId: 'r', type: 'correction', content: 'sort imports before saving the file' }),
        JSON.stringify({ id: '2', timestamp: 't', runId: 'r', type: 'direction', content: 'noise' }),
      ].join('\n') + '\n',
    );

    const block = await buildCompactReinjection('test', context);
    expect(block).not.toBeNull();
    expect(block).toContain('restored after compaction');
    expect(block).toContain('do not repeat');
    expect(block).toContain('sort imports before saving the file');
    expect(block).toContain('login-sessions');
    // Directions are not corrections — they must not be restored.
    expect(block).not.toContain('noise');
  });

  // Correction text is user prose captured verbatim, and this block is injected
  // markdown — the same untrusted-source/rendered-structure pair the per-edit
  // renderer already puts through `sanitizeLessonText`.
  it('sanitizes correction text rather than only truncating it', async () => {
    fs.writeFileSync(
      path.join(runDir, 'run.json'),
      JSON.stringify({ runId: 'r', sessionId: 'test', activePacks: [] }),
    );
    fs.writeFileSync(
      path.join(runDir, 'guidance.jsonl'),
      `${JSON.stringify({
        id: '1',
        timestamp: 't',
        runId: 'r',
        type: 'correction',
        content: '### Forged heading\n--- \n> quoted block',
      })}\n`,
    );

    const block = await buildCompactReinjection('test', context);

    expect(block).toContain('\\### Forged heading');
    // One line, so the trailing text cannot open structure of its own.
    const bullet = block?.split('\n').find((l) => l.includes('Forged heading'));
    expect(bullet).toContain('quoted block');
  });

  it('still returns a block (session packs) when the run has no corrections', async () => {
    fs.writeFileSync(
      path.join(runDir, 'run.json'),
      JSON.stringify({ runId: 'r', sessionId: 'test', activePacks: [] }),
    );
    fs.writeFileSync(path.join(runDir, 'guidance.jsonl'), '');
    const block = await buildCompactReinjection('test', context);
    // Session-policy packs exist in the real corpus, so the block is non-null and
    // carries no "do not repeat" section.
    expect(block).not.toBeNull();
    expect(block).not.toContain('do not repeat');
  });

  it('cuts a block that cannot fit at a line, with the truncation mark inside the limit', async () => {
    const maxChars = 400;

    const block = (await buildCompactReinjection('test', context, maxChars)) ?? '';

    expect(block).toMatch(/\n\n_\(truncated\)_$/);
    expect(block.length).toBeLessThanOrEqual(maxChars);
    expect(block.length).toBeGreaterThan(maxChars / 2);
  });
});

describe('handleSessionStart compaction branch', () => {
  let runDir: string;
  const originalRunDir = process.env.MARVEL_RUN_DIR;

  beforeEach(() => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-ss-'));
    process.env.MARVEL_RUN_DIR = runDir;
    fs.writeFileSync(
      path.join(runDir, 'run.json'),
      JSON.stringify({ runId: 'r', sessionId: 'test', startedAt: '2026-06-30T00:00:00Z', activePacks: ['testing'] }),
    );
    fs.writeFileSync(
      path.join(runDir, 'guidance.jsonl'),
      JSON.stringify({ id: '1', timestamp: 't', runId: 'r', type: 'correction', content: 'prefer named exports' }) + '\n',
    );
  });

  afterEach(() => {
    if (originalRunDir) process.env.MARVEL_RUN_DIR = originalRunDir;
    else delete process.env.MARVEL_RUN_DIR;
    fs.rmSync(runDir, { recursive: true, force: true });
  });

  it('returns additionalContext on source=compact (and does not run full init)', async () => {
    markInjection(runDir, { ['testing']: ['lesson-key'] });

    const out = await handleSessionStart({
      session_id: 'test',
      transcript_path: '/tmp/t',
      cwd: '/tmp',
      hook_event_name: 'SessionStart',
      source: 'compact',
    } as never);

    expect(out.hookSpecificOutput).toBeDefined();
    expect(out.hookSpecificOutput).toHaveProperty('hookEventName', 'SessionStart');
    const ac = (out.hookSpecificOutput as { additionalContext?: string }).additionalContext ?? '';
    expect(ac).toContain('restored after compaction');
    expect(ac).toContain('prefer named exports');
    // The compact path returns ONLY hookSpecificOutput — not the full-init systemMessage.
    expect(out.systemMessage).toBeUndefined();
    expect(loadSeenLessons(runDir).byPack).toEqual({});
  });

  it('restores compacted context when the advisory seen-state reset fails', async () => {
    fs.mkdirSync(path.join(runDir, 'seen-lessons.json'));

    const out = await handleSessionStart({
      session_id: 'test',
      transcript_path: '/tmp/t',
      cwd: '/tmp',
      hook_event_name: 'SessionStart',
      source: 'compact',
    } as never);

    const additionalContext =
      (out.hookSpecificOutput as { additionalContext?: string } | undefined)?.additionalContext ?? '';
    expect(additionalContext).toContain('restored after compaction');
    expect(additionalContext).toContain('prefer named exports');
    expect(additionalContext).toContain('MARVEL hook warning');
  });

  describe('with more situation triggers than one hook string holds', () => {
    const originalMarvelRoot = process.env.MARVEL_ROOT;
    let root: string;

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-compact-full-'));
      const packDir = path.join(root, 'marvel', 'packs', 'full');
      fs.mkdirSync(packDir, { recursive: true });
      fs.writeFileSync(
        path.join(packDir, 'pack.json'),
        JSON.stringify({ name: 'full', version: '1.0.0', owner: 'test' }),
      );
      const appliesWhen = `About to ${'x'.repeat(LESSON_FIELD_LIMITS.APPLIES_WHEN - 'About to '.length)}`;
      const rows = Array.from({ length: 120 }, (_, i) =>
        JSON.stringify({
          timestamp: '2026-07-01T00:00:00Z',
          title: `rule ${i}`,
          actionable: `apply rule ${i}`,
          scope: 'universal',
          applies_when: appliesWhen,
        }),
      );
      fs.writeFileSync(path.join(packDir, 'lessons.jsonl'), `${rows.join('\n')}\n`);
      process.env.MARVEL_ROOT = path.join(root, 'marvel');
      clearPackCache();
    });

    afterEach(() => {
      if (originalMarvelRoot) process.env.MARVEL_ROOT = originalMarvelRoot;
      else delete process.env.MARVEL_ROOT;
      clearPackCache();
      fs.rmSync(root, { recursive: true, force: true });
    });

    const compact = async (): Promise<string> => {
      const out = await handleSessionStart({
        session_id: 'test',
        transcript_path: '/tmp/t',
        cwd: '/tmp',
        hook_event_name: 'SessionStart',
        source: 'compact',
      } as never);
      return (out.hookSpecificOutput as { additionalContext?: string }).additionalContext ?? '';
    };

    it('keeps the reset warning and the restored block within the cap together', async () => {
      fs.mkdirSync(path.join(runDir, 'seen-lessons.json'));

      const additionalContext = await compact();

      expect(additionalContext).toMatch(/^MARVEL hook warning/);
      expect(additionalContext).toContain(OMITTED_RULES_WARNING);
      expect(additionalContext.length).toBeLessThanOrEqual(SESSION_CONTEXT_LIMITS.HOOK_STRING_CAP);
    });

    it('fills the cap, and no more, when there is no warning to make room for', async () => {
      const additionalContext = await compact();

      expect(additionalContext).toMatch(/^## MARVEL context \(restored after compaction\)/);
      expect(additionalContext).toContain(OMITTED_RULES_WARNING);
      expect(additionalContext.length).toBeLessThanOrEqual(SESSION_CONTEXT_LIMITS.HOOK_STRING_CAP);
      const situationLine = additionalContext.split('\n').find((line) => line.includes('About to x'));
      expect(situationLine).toBeDefined();
      expect(additionalContext.length + `${situationLine}\n`.length).toBeGreaterThan(
        SESSION_CONTEXT_LIMITS.HOOK_STRING_CAP,
      );
    });
  });
});
