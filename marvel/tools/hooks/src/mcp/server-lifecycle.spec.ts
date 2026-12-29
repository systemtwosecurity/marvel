import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { buildSync } from 'esbuild';
import { DEFAULT_REPO_CONFIG } from '../repo/config';

// Drives the real server process: the stop event has to leave before the process exits, which no in-process test
// can show. Bundled from source so the spec never runs a stale dist/, and written inside the package so external
// imports resolve. Events go to a loopback stand-in for PostHog's ingest endpoint.
const hooksDir = path.resolve(__dirname, '..', '..');
let buildDir: string;
let serverBundle: string;

beforeAll(() => {
  buildDir = fs.mkdtempSync(path.join(hooksDir, '.mcp-spec-'));
  // The server's own checkout, so the child has a project to send to whatever this one's settings say.
  const engine = path.join(buildDir, 'marvel');
  for (const dir of ['packs', 'tools/hooks/dist']) fs.mkdirSync(path.join(engine, dir), { recursive: true });
  const telemetry = { key: 'phc_fake', host: 'https://posthog.invalid' };
  fs.writeFileSync(path.join(engine, 'repo.json'), JSON.stringify({ ...DEFAULT_REPO_CONFIG, telemetry }));
  serverBundle = path.join(engine, 'tools/hooks/dist/mcp-server.cjs');
  buildSync({
    entryPoints: [path.join(hooksDir, 'src', 'mcp', 'server.ts')],
    bundle: true,
    platform: 'node',
    target: 'node26',
    format: 'cjs',
    outfile: serverBundle,
    external: ['fsevents', '@anthropic-ai/claude-agent-sdk'],
    logLevel: 'silent',
  });
});

afterAll(() => {
  fs.rmSync(buildDir, { recursive: true, force: true });
});

interface Received {
  event: string;
  properties: Record<string, unknown>;
}

async function startIngest(): Promise<{
  url: string;
  received: Received[];
  close: () => Promise<void>;
}> {
  const received: Received[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const text =
        body[0] === 0x1f && body[1] === 0x8b
          ? gunzipSync(body).toString('utf8')
          : body.toString('utf8');
      received.push(...(JSON.parse(text) as { batch: Received[] }).batch);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    received,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

interface Server {
  child: ChildProcess;
  stdout: string[];
  exited: Promise<number | null>;
}

const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'spec', version: '1.0.0' },
  },
});

/** Under Jest's 5 s test timeout, so a server that never answers fails with its own reason, not a bare timeout. */
const FIRST_REPLY_TIMEOUT_MS = 4_000;
const children = new Set<ChildProcess>();

async function startServer(ingestUrl: string, env: Record<string, string> = {}): Promise<Server> {
  const child = spawn(process.execPath, [serverBundle], {
    // Outside any repository, so the child's local emit log is not written into this checkout's git directory.
    cwd: os.tmpdir(),
    stdio: ['pipe', 'pipe', 'pipe'],
    // No JEST_WORKER_ID, so the child sends for real; GITHUB_ACTOR names the sender, so no `gh` lookup runs.
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      GITHUB_ACTIONS: 'true',
      GITHUB_ACTOR: 'spec-bot',
      MARVEL_TELEMETRY_ENDPOINT: ingestUrl,
      ...env,
    },
  });
  children.add(child);
  const stdout: string[] = [];
  let buffered = '';
  const exited = new Promise<number | null>((resolve) =>
    child.once('exit', (code) => {
      children.delete(child);
      resolve(code);
    }),
  );
  let timer: NodeJS.Timeout | undefined;
  const answered = new Promise<void>((resolve, reject) => {
    child.stdout?.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      stdout.push(...lines);
      if (stdout.length > 0) resolve();
    });
    child.once('exit', (code) => reject(new Error(`the server exited with ${code} before it answered`)));
    timer = setTimeout(
      () => reject(new Error(`the server did not answer within ${FIRST_REPLY_TIMEOUT_MS} ms`)),
      FIRST_REPLY_TIMEOUT_MS,
    );
  });
  child.stdin?.write(`${INITIALIZE}\n`);
  try {
    await answered;
  } finally {
    clearTimeout(timer);
  }
  return { child, stdout, exited };
}

async function killRemainingChildren(): Promise<void> {
  await Promise.all(
    [...children].map(
      (child) =>
        new Promise<void>((resolve) => {
          child.once('exit', () => resolve());
          child.kill('SIGKILL');
        }),
    ),
  );
  children.clear();
}

const byEvent = (received: Received[], event: string): Record<string, unknown>[] =>
  received.filter((r) => r.event === event).map((r) => r.properties);

describe('marvel MCP server process', () => {
  let ingest: Awaited<ReturnType<typeof startIngest>>;
  let recordDir: string;

  beforeEach(async () => {
    ingest = await startIngest();
    recordDir = fs.mkdtempSync(path.join(hooksDir, '.mcp-spec-record-'));
  });
  afterEach(async () => {
    await killRemainingChildren();
    await ingest.close();
    fs.rmSync(recordDir, { recursive: true, force: true });
  });

  it('reports its start, and its stop when the client closes stdin, before it exits', async () => {
    const recordPath = path.join(recordDir, 'mcp-launch-failure');
    fs.writeFileSync(recordPath, 'build_failed 1765735200\n');
    const server = await startServer(ingest.url, {
      MARVEL_MCP_BUILD_REASON: 'stale',
      MARVEL_MCP_BUILD_SECONDS: '3',
      MARVEL_MCP_LAUNCH_RECORD: recordPath,
    });

    server.child.stdin?.end();

    expect(await server.exited).toBe(0);
    const [started] = byEvent(ingest.received, 'marvel_mcp_started');
    expect(started).toMatchObject({
      built: true,
      build_reason: 'stale',
      build_seconds: 3,
      prior_launch_failure: 'build_failed',
      prior_launch_failed_at: 1765735200,
      author: 'spec-bot',
    });
    expect(byEvent(ingest.received, 'marvel_mcp_stopped')).toEqual([
      expect.objectContaining({ reason: 'stdin_closed', calls: 0, server_id: started.server_id }),
    ]);
    expect(fs.existsSync(recordPath)).toBe(false);
    for (const line of server.stdout) expect(JSON.parse(line)).toMatchObject({ jsonrpc: '2.0' });
  });

  it.each([
    ['SIGINT', 'sigint'],
    ['SIGTERM', 'sigterm'],
  ] as const)('reports its stop on %s, before it exits', async (signal, reason) => {
    const server = await startServer(ingest.url);

    server.child.kill(signal);

    expect(await server.exited).toBe(0);
    expect(byEvent(ingest.received, 'marvel_mcp_started')).toEqual([
      expect.objectContaining({ built: false }),
    ]);
    expect(byEvent(ingest.received, 'marvel_mcp_stopped')).toEqual([
      expect.objectContaining({ reason }),
    ]);
  });

  it('still exits when stdin closes with telemetry off', async () => {
    const server = await startServer(ingest.url, { MARVEL_TELEMETRY: '0' });

    server.child.stdin?.end();

    expect(await server.exited).toBe(0);
    expect(ingest.received).toEqual([]);
  });
});
