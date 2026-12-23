/**
 * The local review's reviewer roster, read from the `review-*.md` agent files' own frontmatter
 * (`tier`, `select_when`) and selected by the files a diff changes.
 *
 * A CI reviewer that applies the same rule may hold its own copy. marvel/tools/review/roster-agreement.json
 * names sample diffs and the reviewers each must get, and review-roster.spec.ts checks this copy against
 * it, so change the rule, any CI copy and the fixture together.
 */

import * as fs from 'fs';
import * as path from 'path';
import { repoConfig } from '../repo/config';

export interface ChangedFile {
  filename: string;
  /** GitHub's file status words: `added`, `modified`, `removed`, `renamed`. */
  status: string;
}

export interface RosterEntry {
  name: string;
  description: string;
  tier: 'always' | 'conditional';
  /** The agent's `select_when` line. Present on every conditional reviewer. */
  selectWhen?: string;
}

export interface ReviewerSelection {
  /** Spawn on this diff, whatever else matches. */
  always: RosterEntry[];
  /** Spawn only when `selectWhen` matches the diff; the lead reads the diff and decides. */
  conditional: RosterEntry[];
}

function parseFrontmatter(raw: string, filename: string): RosterEntry {
  const block = /^---\n([\s\S]*?)\n---/.exec(raw);
  if (!block) throw new Error(`${filename}: missing frontmatter block`);

  const fields: Record<string, string> = {};
  for (const line of (block[1] ?? '').split('\n')) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const pair = /^([A-Za-z_]+):\s*(.*)$/.exec(line);
    if (!pair) throw new Error(`${filename}: unparseable frontmatter line: ${line}`);
    let value = (pair[2] ?? '').trim();
    if (
      (value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"'))
    ) {
      value = value.slice(1, -1);
    }
    fields[pair[1] ?? ''] = value;
  }

  const { name, description, tier, select_when: selectWhen } = fields;
  if (!name) throw new Error(`${filename}: frontmatter missing name`);
  if (!description) throw new Error(`${filename}: frontmatter missing description`);
  if (tier && tier !== 'always' && tier !== 'conditional') {
    throw new Error(`${filename}: tier must be always|conditional, got "${tier}"`);
  }
  if (tier === 'conditional' && !selectWhen) {
    throw new Error(`${filename}: conditional tier requires select_when`);
  }
  return {
    name,
    description,
    tier: tier === 'always' ? 'always' : 'conditional',
    ...(selectWhen ? { selectWhen } : {}),
  };
}

/** Every `review-*.md` agent under `agentsDir`, in file-name order. A missing directory is an empty roster. */
export function loadReviewRoster(agentsDir: string): RosterEntry[] {
  if (!fs.existsSync(agentsDir)) return [];
  return fs
    .readdirSync(agentsDir)
    .filter((file) => file.startsWith('review-') && file.endsWith('.md'))
    .sort()
    .map((file) => parseFrontmatter(fs.readFileSync(path.join(agentsDir, file), 'utf8'), file));
}

const EXECUTABLE_PATH =
  /\.(?:c|cc|cpp|cs|go|java|js|jsx|kt|kts|mjs|mts|php|py|rb|rs|sh|sql|ts|tsx|vue)$/i;
const STRUCTURAL_PATH =
  /(^|\/)(?:project\.json|package\.json|pyproject\.toml|pnpm-workspace\.yaml|nx\.json|tsconfig(?:\.[^/]+)?\.json)$|^\.github\/(?:actions|workflows)\/|(?:^|\/)infrastructure\/|(?:^|\/)(?:migrations?|schemas?)(?:\/|[.-])/i;
const SECURITY_PATH =
  /(^|\/)(?:auth|guards?|permissions?|secrets?|crypto|tokens?|jwt|middleware)(?:$|[/.-])/i;
const GATE_PATH =
  /^\.github\/workflows\/|^\.claude\/settings\.json$|^marvel\/security\/|^marvel\/(?:.*\/)?repo\.json$|^marvel\/tools\/hooks\/(?:src\/(?:repo\/|verify\/command(?:s-planner)?\.ts|lib\/(?:paths|settings-nudge|protected-writes|style-rewrite|curl-target|mcp-gate|external-rules|force-push-main|command-parser|bash-security-gate|agent-evaluator|security-llm|daemon-request|read-stdin|llm-race-gate|recursion-token|evaluation-schemas|eval-sdk-client|eval-pipe-client)\.ts|hooks\/(?:permission-request|pre-tool-use|post-tool-use|registry)\.ts|(?:daemon|cli|codex-adapter)\.ts|scripts\/)|scripts\/[^/]+$)/;

/** Whether the path matches the built-in pattern or one `marvel/repo.json` adds. */
function isPathOf(builtIn: RegExp, added: readonly string[], file: string): boolean {
  return builtIn.test(file) || added.some((pattern) => new RegExp(pattern, 'i').test(file));
}

function projectOwner(file: string): string | undefined {
  for (const projectRoot of repoConfig().review.projectRoots) {
    const parts = projectRoot.split('/').filter(Boolean);
    const depth = parts.length;
    const segments = file.split('/');
    const inRoot = parts.every((part, index) => part === '*' || part === segments[index]);
    // A file directly in the root belongs to no project.
    if (inRoot && segments.length > depth + 1) return segments.slice(0, depth + 1).join('/');
  }
  return file.startsWith('marvel/') ? 'marvel' : undefined;
}

function hasStructuralChanges(files: readonly ChangedFile[]): boolean {
  const owners = new Set(files.map((file) => projectOwner(file.filename)).filter(Boolean));
  return (
    owners.size > 1 ||
    files.some(
      (file) =>
        file.status === 'removed' ||
        file.status === 'renamed' ||
        isPathOf(STRUCTURAL_PATH, repoConfig().review.structuralPaths, file.filename),
    )
  );
}

/**
 * The reviewers for one diff. A local review runs only when the review risk rule or the user asks
 * for one, so it selects as for a high-risk diff.
 */
export function selectReviewers(
  roster: readonly RosterEntry[],
  files: readonly ChangedFile[],
): ReviewerSelection {
  const executable = files.some((file) => EXECUTABLE_PATH.test(file.filename));
  const structural = hasStructuralChanges(files);
  const security = files.some((file) =>
    isPathOf(SECURITY_PATH, repoConfig().review.securityPaths, file.filename),
  );
  const gate = files.some((file) => isPathOf(GATE_PATH, repoConfig().review.gatePaths, file.filename));

  const selected = roster.flatMap((entry): RosterEntry[] => {
    switch (entry.name) {
      case 'review-learnings-researcher':
        return [];
      case 'review-correctness':
        return [{ ...entry, tier: 'always' }];
      case 'review-architecture':
        return structural ? [{ ...entry, tier: 'always' }] : [];
      case 'review-testing':
        return executable ? [{ ...entry, tier: 'always' }] : [];
      case 'review-security':
        return [security ? { ...entry, tier: 'always' } : entry];
      case 'review-gate-safety':
        return [gate ? { ...entry, tier: 'always' } : entry];
      default:
        return [entry];
    }
  });

  return {
    always: selected.filter((entry) => entry.tier === 'always'),
    conditional: selected.filter((entry) => entry.tier === 'conditional'),
  };
}
