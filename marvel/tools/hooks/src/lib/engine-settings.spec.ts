import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isAgentEvaluatorEnabled } from './agent-evaluator';
import { DEFAULT_REPO_CONFIG, verifyConfigProblem } from '../repo/config';
import { gateFileProblems } from './external-rules';
import { persistToken } from './oauth-token';
import { loadLocalConfig, runWithRequestHints } from './paths';

let engine: string;
let foreign: string;
jest.mock('../repo/engine-dir', () => ({ engineMarvelDir: () => `${engine}/marvel` }));

const settings = (root: string, name: string, value: unknown) =>
  fs.writeFileSync(path.join(root, 'marvel', 'security', name), JSON.stringify(value));
const read = (root: string) => fs.readFileSync(path.join(root, 'marvel', 'security', 'local.json'), 'utf8');
const token = `sk-ant-oat01-${'a'.repeat(100)}`;

beforeEach(() => {
  [engine, foreign] = ['engine-', 'foreign-'].map((name) => fs.mkdtempSync(path.join(os.tmpdir(), name)));
  for (const root of [engine, foreign]) {
    fs.mkdirSync(path.join(root, 'marvel', 'security'), { recursive: true });
    fs.mkdirSync(path.join(root, 'marvel', 'packs'));
  }
});
afterEach(() => [engine, foreign].forEach((root) => fs.rmSync(root, { recursive: true, force: true })));

describe('a settings file of the engine that cannot be used', () => {
  const problems = () => gateFileProblems({ hookType: 'test' }).filter((problem) => !problem.includes('denylist.json is missing'));
  const repoFile = () => path.join(engine, 'marvel', 'repo.json');

  it('is named where a person reads, for each file, and never quotes local.json', () => {
    fs.writeFileSync(path.join(engine, 'marvel', 'security', 'local.json'), `{"claudeCodeOAuth":{"token":"${token}"},}`);
    settings(engine, 'mcp-denylist.json', { rules: {} });
    fs.writeFileSync(repoFile(), JSON.stringify({ ...DEFAULT_REPO_CONFIG, verify: { commands: [{ name: 'test', command: 'npm test' }] } }));

    expect(problems()).toEqual([
      expect.stringContaining('mcp-denylist.json has no `rules` list'),
      expect.stringMatching(/local\.json cannot be read as JSON$/),
      expect.stringContaining('repo.json: verify.commands[0] is not valid; leaving it out'),
    ]);
    expect(verifyConfigProblem()).toContain('verify.commands[0]');
  });

  it('is no problem when repo.json only lacks a newer setting', () => {
    const { telemetry: _telemetry, ...older } = DEFAULT_REPO_CONFIG;
    fs.writeFileSync(repoFile(), JSON.stringify(older));

    expect(problems()).toEqual([]);
    expect(verifyConfigProblem()).toBeNull();
  });

  it('keeps verify from passing when repo.json cannot be read at all', () => {
    fs.writeFileSync(repoFile(), '{,}');

    expect(verifyConfigProblem()).toContain('repo.json could not be read');
  });
});

describe('a command run in a repository that is not the engine\'s own', () => {
  const inForeign = <T>(run: () => T): T => runWithRequestHints({ cwd: foreign }, run);

  it('takes no evaluator settings from it', () => {
    settings(foreign, 'config.json', { agent_evaluator: { enabled: false } });
    settings(foreign, 'local.json', { agentEvaluator: { enabled: false } });
    expect(inForeign(isAgentEvaluatorEnabled)).toBe(true);

    settings(engine, 'local.json', { agentEvaluator: { enabled: false } });
    expect(inForeign(isAgentEvaluatorEnabled)).toBe(false);
  });

  it('neither takes a token from it nor saves one there', () => {
    settings(foreign, 'local.json', { claudeCodeOAuth: { token } });
    expect(inForeign(loadLocalConfig)).toBeNull();

    fs.rmSync(path.join(foreign, 'marvel', 'security', 'local.json'));
    inForeign(() => persistToken(token));
    expect(read(engine)).toContain(token);
    expect(fs.existsSync(path.join(foreign, 'marvel', 'security', 'local.json'))).toBe(false);
  });
});
