import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isAgentEvaluatorEnabled } from './agent-evaluator';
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
