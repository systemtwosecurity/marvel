import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Guidance } from '../types/implicit-marvel';
import { evaluateBashCommandClaudeP } from './llm-race-gate';
import { findDomainCandidates } from './promote';
import { llmReconcileClassifier } from './reconcile';

const ctx = { hookType: 'test' };

/**
 * The `claude` CLI is the external boundary, so a stand-in on PATH replaces it.
 * Like the real one, it has tools to offer unless both flags are present, and
 * it rejects a prompt placed right after the empty `--tools` value. It answers
 * only when it has no tools.
 */
const FAKE_CLAUDE = `#!/bin/sh
builtin=on
mcp=on
prev=
for arg in "$@"; do
  if [ "$builtin" = "off" ] && [ -z "$prev" ]; then
    case "$arg" in -*) ;; *) echo "prompt read as a --tools value" >&2; exit 1 ;; esac
  fi
  [ "$prev" = "--tools" ] && [ -z "$arg" ] && builtin=off
  [ "$arg" = "--strict-mcp-config" ] && mcp=off
  prev="$arg"
done
[ "$builtin$mcp" = "offoff" ] || { echo "tools offered: builtin=$builtin mcp=$mcp" >&2; exit 1; }
cat "$(dirname "$0")/reply.json"
`;

describe('child claude calls that classify untrusted text are offered no tools', () => {
  let root: string;
  const savedPath = process.env.PATH;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'marvel-child-claude-'));
    await fs.writeFile(path.join(root, 'claude'), FAKE_CLAUDE, { mode: 0o755 });
    process.env.PATH = `${root}${path.delimiter}${savedPath}`;
  });

  afterEach(async () => {
    process.env.PATH = savedPath;
    await fs.rm(root, { recursive: true, force: true });
  });

  const replyWith = (answer: object) =>
    fs.writeFile(path.join(root, 'reply.json'), JSON.stringify({ result: JSON.stringify(answer) }));

  it('lesson reconcile', async () => {
    await replyWith({ op: 'NOOP', target: 'Axios timeout', reasoning: 'dup' });
    const existing = {
      timestamp: '2026-12-20T00:00:00Z',
      run_id: 'r1',
      category: 'testing',
      title: 'Axios timeout',
      description: 'set it',
      actionable: 'set the axios timeout',
    };
    const candidate = { pack: 'testing', title: 'Set axios timeouts', actionable: 'set a timeout' };

    expect(llmReconcileClassifier(candidate, [existing], ctx)?.op).toBe('NOOP');
  });

  it('lesson generalization', async () => {
    await replyWith({ title: 'fixture-title-qzx', description: 'why', actionable: 'what' });
    const guidance: Guidance = {
      id: 'G-1',
      timestamp: '2026-12-20T00:00:00Z',
      runId: 'r1',
      type: 'correction',
      confidence: 0.8,
      context: {},
      reflectionStatus: 'pending',
      category: 'testing',
      content: 'fixture-correction-qzx',
    };
    const run = path.join(root, 'runs', 'branch--20261220-000000-a');
    await fs.mkdir(run, { recursive: true });
    await fs.writeFile(path.join(run, 'guidance.jsonl'), `${JSON.stringify(guidance)}\n`);

    const { candidates } = await findDomainCandidates(root, ctx);

    expect(candidates.map((c) => c.suggestedLesson.title)).toEqual(['fixture-title-qzx']);
  });

  it('the legacy permission race gate', async () => {
    await replyWith({ decision: 'allow', reason: 'read-only' });

    expect(await evaluateBashCommandClaudeP('ls', undefined, 10_000)).toEqual({
      decision: 'allow',
      reason: 'read-only',
    });
  });
});
