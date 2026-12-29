import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { KnownExternal, RepoSnapshot } from './refs';

const MANIFEST = 'tools/agent-skills/manifest.json';
const MCP_CONFIG = '.mcp.json';
const MAX_GIT_OUTPUT = 256 * 1024 * 1024;

interface Named {
  name: string;
}

function git(root: string, args: string[], stdin?: string): string {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    input: stdin,
    maxBuffer: MAX_GIT_OUTPUT,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function nulList(text: string): string[] {
  return text.split('\0').filter((entry) => entry !== '');
}

function names(entries: unknown): string[] {
  return Array.isArray(entries) ? (entries as Named[]).map((entry) => entry.name) : [];
}

interface Manifest {
  exhaustive?: boolean;
  roots?: { removedClaudeCommands?: string };
  knownExternal?: Record<keyof KnownExternal, unknown>;
}

function readManifest(root: string, files: ReadonlySet<string>): Manifest {
  if (!files.has(MANIFEST)) return {};
  return JSON.parse(readFileSync(join(root, MANIFEST), 'utf8')) as Manifest;
}

function readRepoMcpServers(root: string, files: ReadonlySet<string>): string[] {
  if (!files.has(MCP_CONFIG)) return [];
  const config = JSON.parse(readFileSync(join(root, MCP_CONFIG), 'utf8')) as {
    mcpServers?: Record<string, unknown>;
  };
  return Object.keys(config.mcpServers ?? {});
}

export type ProjectTargets = ReadonlyMap<string, ReadonlySet<string>>;

interface ProjectGraph {
  graph?: { nodes?: Record<string, { data?: { targets?: Record<string, unknown> } }> };
}

/**
 * Nx's own project graph, so inferred targets count. Nx Cloud is switched off: the check must
 * answer from the checkout alone.
 */
export function nxProjectTargets(root: string): ProjectTargets {
  const text = execFileSync('pnpm', ['exec', 'nx', 'graph', '--file=stdout'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, NX_NO_CLOUD: 'true' },
    maxBuffer: MAX_GIT_OUTPUT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const graph = JSON.parse(text.slice(text.indexOf('{'))) as ProjectGraph;
  return new Map(
    Object.entries(graph.graph?.nodes ?? {}).map(([name, node]) => [
      name,
      new Set(Object.keys(node.data?.targets ?? {})),
    ]),
  );
}

/** Tracked and untracked-but-not-ignored files, so the answer matches what a commit would hold. */
export function readRepo(
  root: string,
  readTargets: (root: string) => ProjectTargets = nxProjectTargets,
): RepoSnapshot {
  let targets: ProjectTargets | undefined;
  const deleted = new Set(nulList(git(root, ['ls-files', '-z', '--deleted'])));
  const files = new Set(
    nulList(git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])).filter(
      (file) => !deleted.has(file),
    ),
  );
  const manifest = readManifest(root, files);
  return {
    files,
    read: (file) => readFileSync(join(root, file), 'utf8'),
    ignored: (paths) => {
      if (paths.length === 0) return new Set();
      try {
        return new Set(nulList(git(root, ['check-ignore', '-z', '--stdin'], paths.join('\0'))));
      } catch (error) {
        // git check-ignore exits 1 when no path is ignored.
        if ((error as { status?: number }).status === 1) return new Set();
        throw error;
      }
    },
    repoMcpServers: readRepoMcpServers(root, files),
    // A manifest that leaves the repository's own commands alone has removed nothing.
    removedRoots:
      manifest.exhaustive !== false && manifest.roots?.removedClaudeCommands ? [manifest.roots.removedClaudeCommands] : [],
    knownExternal: {
      slashCommands: names(manifest.knownExternal?.slashCommands),
      agentTypes: names(manifest.knownExternal?.agentTypes),
      mcpServers: names(manifest.knownExternal?.mcpServers),
      notReferences: names(manifest.knownExternal?.notReferences),
    },
    exhaustiveSkills: manifest.exhaustive !== false,
    projectTargets: () => {
      targets ??= readTargets(root);
      return targets;
    },
  };
}
