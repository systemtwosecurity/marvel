import { basename, dirname, posix } from 'path';
import {
  IGNORE_MARKER,
  agentPackKeys,
  appRouteOf,
  isInstructionFile,
  isSettingsFile,
  referencesIn,
  scanMarkdown,
  settingsReferencesIn,
  sourceLines,
  type NxTarget,
  type RefKind,
  type Reference,
} from './rules';
import { REPO_CONFIG_FILE } from '../repo/config';

const NX_CONFIG = 'nx.json';

export interface KnownExternal {
  slashCommands: readonly string[];
  agentTypes: readonly string[];
  mcpServers: readonly string[];
  /** Tokens that read like a reference and are not one, such as a URL path or a protocol method. */
  notReferences: readonly string[];
}

/** What the check needs from a checkout. Paths are repo-relative with forward slashes. */
export interface RepoSnapshot {
  files: ReadonlySet<string>;
  read(file: string): string;
  /** The subset of `paths` that git ignores, answered in one call. */
  ignored(paths: readonly string[]): ReadonlySet<string>;
  repoMcpServers: readonly string[];
  /** Directories recorded as removed; text may still say what used to live there. */
  removedRoots: readonly string[];
  knownExternal: KnownExternal;
  /** True when every skill folder must be in the skills manifest; false lets the repository keep skills of its own. */
  exhaustiveSkills: boolean;
  /** Each Nx project's task targets, inferred ones included. Read on first use, since it is slow. */
  projectTargets(): ReadonlyMap<string, ReadonlySet<string>>;
}

export interface Finding {
  file: string;
  line: number;
  kind: RefKind;
  name: string;
  /** The repo paths that would have satisfied the reference. */
  missing: string[];
}

export interface DanglingRefOptions {
  /** Files whose task targets go unchecked, because reading the project graph costs more than they warrant. */
  skipTargetsIn?: (file: string) => boolean;
}

/** Nx takes a scoped project's bare name (`web` for `@acme/web`) when only one project ends in it. */
function projectNamed(
  projects: ReadonlyMap<string, ReadonlySet<string>>,
  name: string,
): ReadonlySet<string> | undefined {
  const exact = projects.get(name);
  if (exact !== undefined) return exact;
  const scoped = [...projects.keys()].filter((project) => project.endsWith(`/${name}`));
  return scoped.length === 1 ? projects.get(scoped[0]) : undefined;
}

function hasTarget(targets: ReadonlySet<string>, nx: NxTarget): boolean {
  if (targets.has(nx.target)) return true;
  const configuration = nx.target.lastIndexOf(':');
  return nx.configurable && configuration > 0 && targets.has(nx.target.slice(0, configuration));
}

function directoriesOf(files: ReadonlySet<string>): Set<string> {
  const directories = new Set<string>();
  for (const file of files) {
    for (let dir = dirname(file); dir !== '.' && !directories.has(dir); dir = dirname(dir)) {
      directories.add(dir);
    }
  }
  return directories;
}

function topLevelOf(directories: ReadonlySet<string>): Set<string> {
  return new Set([...directories].filter((dir) => !dir.includes('/')));
}

export function findDanglingRefs(repo: RepoSnapshot, options: DanglingRefOptions = {}): Finding[] {
  const directories = directoriesOf(repo.files);
  const topLevel = topLevelOf(directories);
  const commands = new Set(repo.knownExternal.slashCommands);
  const agentTypes = new Set(repo.knownExternal.agentTypes);
  const notReferences = new Set(repo.knownExternal.notReferences);
  const mcpServers = new Set([...repo.repoMcpServers, ...repo.knownExternal.mcpServers]);

  const routes = new Set([...directories].map(appRouteOf));
  const allFiles = [...repo.files];

  // A skill's files name its own scripts and references from the skill's directory. A place
  // above the checkout is no repo path, and git refuses to answer for one, so a reference with
  // no candidate left dangles.
  const pathCandidates = (file: string, name: string): string[] => {
    const trimmed = posix.normalize(name.replace(/\/+$/, ''));
    const skillRoot = /^\.claude\/skills\/[^/]+/.exec(file)?.[0];
    return [
      trimmed,
      posix.join(dirname(file), trimmed),
      ...(skillRoot ? [posix.join(skillRoot, trimmed)] : []),
    ].filter((path) => path !== '..' && !path.startsWith('../'));
  };
  const exists = (path: string): boolean => repo.files.has(path) || directories.has(path);
  // Prose often names a file from its package's directory (`tools/report/build.ts`). That is
  // accepted only when it is long enough to be specific and names one place, so a stale
  // `scripts/foo.ts` does not pass because some other `scripts/foo.ts` exists.
  const namesOneTrackedPlace = (name: string): boolean => {
    const tail = posix.normalize(name.replace(/\/+$/, ''));
    if (tail.startsWith('.') || tail.split('/').length < 3) return false;
    const places = new Set<string>();
    for (const file of allFiles) {
      if (file.endsWith(`/${tail}`)) places.add(file);
      const inside = file.indexOf(`/${tail}/`);
      if (inside !== -1) places.add(file.slice(0, inside + tail.length + 1));
      if (places.size > 1) return false;
    }
    return places.size === 1;
  };
  const removed = (path: string): boolean =>
    repo.removedRoots.some((root) => path === root || path.startsWith(`${root}/`));

  const resolves = (file: string, ref: Reference): boolean => {
    if (notReferences.has(ref.kind === 'command' ? `/${ref.name}` : ref.name)) return true;
    switch (ref.kind) {
      case 'skill':
        return repo.files.has(`.claude/skills/${ref.name}/SKILL.md`) || commands.has(ref.name);
      case 'command':
        return (
          repo.files.has(`.claude/skills/${ref.name}/SKILL.md`) ||
          commands.has(ref.name) ||
          routes.has(ref.name) ||
          (!repo.exhaustiveSkills && repo.files.has(`.claude/commands/${ref.name}.md`))
        );
      case 'agent':
        return repo.files.has(`.claude/agents/${ref.name}.md`) || agentTypes.has(ref.name);
      case 'MCP server':
        return mcpServers.has(ref.name);
      case 'path': {
        return pathCandidates(file, ref.name).some((path) => exists(path) || removed(path));
      }
      case 'target': {
        const nx = ref.nx as NxTarget;
        if (options.skipTargetsIn?.(file) || !repo.files.has(NX_CONFIG)) return true;
        const projects = repo.projectTargets();
        if (nx.project === undefined) return [...projects.values()].some((targets) => hasTarget(targets, nx));
        const targets = projectNamed(projects, nx.project);
        return targets !== undefined && hasTarget(targets, nx);
      }
    }
  };
  const missingFor = (file: string, ref: Reference): string[] => {
    switch (ref.kind) {
      case 'skill':
      case 'command':
        return [`.claude/skills/${ref.name}/SKILL.md`];
      case 'agent':
        return [`.claude/agents/${ref.name}.md`];
      case 'path':
        return pathCandidates(file, ref.name);
      default:
        return [];
    }
  };

  const dangling: Finding[] = [];
  const check = (file: string, line: number, refs: Reference[]): void => {
    for (const ref of refs) {
      if (!resolves(file, ref)) {
        dangling.push({ file, line, kind: ref.kind, name: ref.name, missing: missingFor(file, ref) });
      }
    }
  };

  for (const file of [...repo.files].sort()) {
    if (isInstructionFile(file)) {
      sourceLines(repo.read(file)).forEach((line, index) => {
        if (!line.text.includes(IGNORE_MARKER)) check(file, index + 1, referencesIn(line, topLevel));
      });
    } else if (isSettingsFile(file)) {
      repo
        .read(file)
        .split('\n')
        .forEach((text, index) => check(file, index + 1, settingsReferencesIn(text)));
    }
  }

  if (repo.files.has(REPO_CONFIG_FILE)) {
    for (const key of agentPackKeys(repo.read(REPO_CONFIG_FILE))) {
      check(REPO_CONFIG_FILE, key.line, [{ kind: 'agent', name: key.name }]);
    }
  }

  // An ignored path named from its package's directory (`scripts/bench/.cache/`) has no tracked
  // file to end, so it is looked for under every tracked directory its parent ends.
  const underTrackedParent = (path: string): string[] => {
    const parent = dirname(path);
    if (parent === '.') return [];
    return [...directories]
      .filter((directory) => directory.endsWith(`/${parent}`))
      .map((directory) => `${directory}/${basename(path)}`);
  };
  const ignorable = new Map(
    dangling
      .filter((finding) => finding.kind === 'path')
      .map((finding) => {
        const candidates = pathCandidates(finding.file, finding.name);
        const fromRoot = candidates.slice(0, 1).flatMap(underTrackedParent);
        return [finding, [...candidates, ...fromRoot]] as const;
      }),
  );
  // A directory-only ignore pattern (`dist/`) matches a missing path only when it ends in a slash.
  const ignored = repo.ignored([
    ...new Set([...ignorable.values()].flat().flatMap((path) => [path, `${path}/`])),
  ]);
  return dangling.filter((finding) => {
    const places = ignorable.get(finding);
    if (places === undefined) return true;
    return (
      !places.some((path) => ignored.has(path) || ignored.has(`${path}/`)) &&
      !namesOneTrackedPlace(finding.name)
    );
  });
}

export interface UnclosedFence {
  file: string;
  line: number;
}

export function findUnclosedFences(repo: RepoSnapshot): UnclosedFence[] {
  const unclosed: UnclosedFence[] = [];
  for (const file of [...repo.files].sort()) {
    if (!isInstructionFile(file)) continue;
    const line = scanMarkdown(repo.read(file)).unclosedFenceLine;
    if (line !== null) unclosed.push({ file, line });
  }
  return unclosed;
}

export function renderUnclosedFences(unclosed: readonly UnclosedFence[]): string {
  return unclosed.map(({ file, line }) => `${file}:${line}: code fence is never closed\n`).join('');
}

export function renderFindings(findings: readonly Finding[]): string {
  return findings
    .map(({ file, line, kind, name }) => `${file}:${line}: ${kind} "${name}" does not exist\n`)
    .join('');
}
