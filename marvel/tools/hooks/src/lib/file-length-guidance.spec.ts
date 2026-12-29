import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('child_process', () => ({
  ...jest.requireActual<typeof import('child_process')>('child_process'),
  spawn: jest.fn(() => jest.requireActual<typeof import('./fake-child.testing')>('./fake-child.testing').fakeChild()),
}));

import { handleFormatLint } from '../hooks/post-tool-use';
import { SOFT_CEILINGS } from './file-length-guidance';

/**
 * The guidance is emitted from inside `handleFormatLint`, which bails early for
 * a file with neither a formatter handler nor comment-hygiene candidacy. That
 * makes SOFT_CEILINGS a partial declaration of intent: an extension added there
 * warns only if it also clears that gate. This suite pins the invariant at the
 * public seam, so adding an unhandled extension fails here rather than shipping
 * a ceiling that silently never fires.
 */
describe('file-length guidance reaches every extension it declares a ceiling for', () => {
  const originalProjectDir = process.env.CLAUDE_PROJECT_DIR;
  const originalRunDir = process.env.MARVEL_RUN_DIR;
  let projectDir: string;
  let runDir: string;

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-loc-project-'));
    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'marvel-loc-run-'));
    process.env.CLAUDE_PROJECT_DIR = projectDir;
    process.env.MARVEL_RUN_DIR = runDir;
  });

  afterEach(() => {
    if (originalProjectDir) process.env.CLAUDE_PROJECT_DIR = originalProjectDir;
    else delete process.env.CLAUDE_PROJECT_DIR;
    if (originalRunDir) process.env.MARVEL_RUN_DIR = originalRunDir;
    else delete process.env.MARVEL_RUN_DIR;
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(runDir, { recursive: true, force: true });
  });

  async function contextFor(ext: string, lineCount: number): Promise<string> {
    const file = path.join(projectDir, `probe${ext}`);
    fs.writeFileSync(file, Array.from({ length: lineCount }, (_, i) => `line ${i}`).join('\n'));
    const result = await handleFormatLint({
      tool_name: 'Write',
      tool_input: { file_path: file },
    } as never);
    const output = result.hookSpecificOutput;
    return output && 'additionalContext' in output ? (output.additionalContext ?? '') : '';
  }

  it.each(Object.entries(SOFT_CEILINGS))('warns for %s above its %i-line ceiling', async (ext, ceiling) => {
    expect(await contextFor(ext, ceiling + 25)).toContain('above the');
  });

  it.each(Object.entries(SOFT_CEILINGS))('stays quiet for %s at its %i-line ceiling', async (ext, ceiling) => {
    expect(await contextFor(ext, ceiling)).not.toContain('File Length Guidance');
  });
});
