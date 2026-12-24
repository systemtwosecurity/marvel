import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { handlePostToolUse } from './post-tool-use';
import { handlePostToolUseFailure } from './post-tool-use-failure';

const SESSION_ID = 'trace-scrub-session';
const FAKE_KEY_ID = 'AKIA' + 'X'.repeat(16);
const FAKE_JWT = ['eyJ' + 'a'.repeat(12), 'eyJ' + 'b'.repeat(12), 'c'.repeat(12)].join('.');

describe('tool trace scrubbing', () => {
  const originalRunDir = process.env.MARVEL_RUN_DIR;
  let runDir: string;

  const written = (file: string): string => fs.readFileSync(path.join(runDir, file), 'utf8');

  beforeEach(() => {
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-trace-scrub-'));
    process.env.MARVEL_RUN_DIR = runDir;
    fs.writeFileSync(
      path.join(runDir, 'run.json'),
      JSON.stringify({ runId: 'trace-scrub-run', sessionId: SESSION_ID }),
    );
  });

  afterEach(() => {
    if (originalRunDir) process.env.MARVEL_RUN_DIR = originalRunDir;
    else delete process.env.MARVEL_RUN_DIR;
    fs.rmSync(runDir, { recursive: true, force: true });
  });

  it('keeps a secret in a tool input or response out of the trace and the run state', () => {
    handlePostToolUse({
      session_id: SESSION_ID,
      tool_name: 'Bash',
      tool_input: { command: `aws configure set aws_access_key_id ${FAKE_KEY_ID}` },
      tool_response: { stdout: `token ${FAKE_JWT}`, stderr: '' },
    } as never);

    const trace = written('tool_calls.jsonl');
    expect(JSON.parse(trace)).toMatchObject({
      tool: 'Bash',
      input_summary: 'aws configure set aws_access_key_id [REDACTED_AWS_KEY]',
    });
    expect(trace).not.toContain(FAKE_KEY_ID);
    expect(trace).not.toContain(FAKE_JWT);
    expect(written('run.json')).not.toContain(FAKE_KEY_ID);
  });

  it('keeps a secret that straddles the summary limit out of the trace', () => {
    handlePostToolUse({
      session_id: SESSION_ID,
      tool_name: 'Bash',
      tool_input: { command: `echo ${'x'.repeat(185)} ${FAKE_JWT}` },
      tool_response: '',
    } as never);

    expect(written('tool_calls.jsonl')).not.toContain('eyJ');
  });

  it('keeps a secret in a failed tool call out of the trace and the run state', async () => {
    await handlePostToolUseFailure({
      session_id: SESSION_ID,
      tool_name: 'Bash',
      tool_input: { command: `curl -u ${FAKE_KEY_ID} https://example.test` },
      error: `request failed: ${FAKE_JWT}`,
    } as never);

    const trace = written('tool_calls.jsonl');
    expect(JSON.parse(trace)).toMatchObject({ tool: 'Bash', success: false });
    expect(trace).not.toContain(FAKE_KEY_ID);
    expect(trace).not.toContain(FAKE_JWT);
    expect(written('run.json')).not.toContain(FAKE_KEY_ID);
  });

  it('keeps a secret that straddles the summary limit out of a failed tool call', async () => {
    const filler = 'x'.repeat(185);

    await handlePostToolUseFailure({
      session_id: SESSION_ID,
      tool_name: 'Bash',
      tool_input: { command: `echo ${filler} ${FAKE_JWT}` },
      error: `${filler} ${FAKE_JWT}`,
    } as never);

    const trace = written('tool_calls.jsonl');
    expect(JSON.parse(trace)).toMatchObject({
      input_summary: `echo ${filler} [REDAC...`,
      output_summary: `${filler} [REDACTED_JWT]`,
    });
    expect(trace).not.toContain('eyJ');
    expect(written('run.json')).not.toContain('eyJ');
  });
});
