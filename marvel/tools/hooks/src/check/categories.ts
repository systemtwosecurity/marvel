/**
 * The rules for skills that come from outside the repo. An adopted skill is an
 * unmodified snapshot in its wrapper's `upstream/` folder, a called skill is a built-in or plugin
 * skill that one of ours invokes, and an installed-only skill is neither.
 */
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join, posix } from 'path';
import type { Problem } from './change';
import type { RepoSnapshot } from './refs';

const SKILLS_MANIFEST = 'tools/agent-skills/manifest.json';
const SETTINGS = '.claude/settings.json';
const SNAPSHOT_MANIFEST = /^\.claude\/skills\/([^/]+)\/upstream\/manifest\.json$/;
const SNAPSHOT_MANIFEST_NAME = 'manifest.json';
const COMMIT = /^[0-9a-f]{40}$/;
const PLUGIN_KIND = 'external-plugin';
const REPO_CATEGORIES: readonly string[] = ['ours', 'adopted'];
const PLUGIN_CATEGORIES: readonly string[] = ['called', 'installed-only'];
/** Codex loads every file of this name under a skills folder as a skill of its own. */
const SKILL_FILE = 'SKILL.md';

interface SkillEntry {
  name: string;
  kind?: string;
  /** For a plugin skill, the marketplace its plugin comes from. */
  source?: string | null;
  category?: string;
  calls?: string[];
  calledFrom?: string;
  fork?: { source?: string; commit?: string; reason?: string };
}

interface SnapshotManifest {
  source?: string;
  commit?: string;
  license?: string;
  files?: Record<string, { path?: string; sha256?: string }>;
}

function snapshotManifestOf(skill: string): string {
  return `.claude/skills/${skill}/upstream/${SNAPSHOT_MANIFEST_NAME}`;
}

function snapshotProblems(repo: RepoSnapshot, root: string, manifestFile: string): Problem[] {
  const folder = posix.dirname(manifestFile);
  const manifest = JSON.parse(repo.read(manifestFile)) as SnapshotManifest;
  const problems: Problem[] = [];
  const report = (text: string, file = manifestFile): void => {
    problems.push({ text, files: [manifestFile, file] });
  };
  if (!manifest.source || !manifest.license || !COMMIT.test(manifest.commit ?? '')) {
    report(`${manifestFile}: must name a source, a license and a 40-character commit`);
  }
  const recorded = manifest.files ?? {};
  for (const [name, entry] of Object.entries(recorded)) {
    const file = `${folder}/${name}`;
    if (posix.basename(name) === SKILL_FILE) {
      report(
        `${file}: a snapshot is never named ${SKILL_FILE}, because Codex would load it as a skill under its outside name`,
        file,
      );
    }
    if (!repo.files.has(file)) {
      report(`${manifestFile}: snapshot file "${name}" is missing`, file);
      continue;
    }
    const actual = createHash('sha256').update(readFileSync(join(root, file))).digest('hex');
    if (actual !== entry.sha256) {
      report(
        `${file}: content does not match the sha256 recorded in ${SNAPSHOT_MANIFEST_NAME} (recorded ${entry.sha256 ?? 'none'}, found ${actual})`,
        file,
      );
    }
  }
  for (const file of [...repo.files].sort()) {
    if (!file.startsWith(`${folder}/`) || file === manifestFile) continue;
    if (!(file.slice(folder.length + 1) in recorded)) {
      report(`${file}: is in a snapshot folder and ${SNAPSHOT_MANIFEST_NAME} does not record it`, file);
    }
  }
  return problems;
}

function enabledMarketplaces(repo: RepoSnapshot): Set<string> {
  if (!repo.files.has(SETTINGS)) return new Set();
  const settings = JSON.parse(repo.read(SETTINGS)) as { enabledPlugins?: Record<string, boolean> };
  return new Set(
    Object.entries(settings.enabledPlugins ?? {})
      .filter(([, enabled]) => enabled)
      .map(([plugin]) => plugin.slice(plugin.indexOf('@') + 1)),
  );
}

function categoryProblems(repo: RepoSnapshot, skills: readonly SkillEntry[]): Problem[] {
  const problems: Problem[] = [];
  const report = (skill: SkillEntry, message: string): void => {
    problems.push({
      text: `${SKILLS_MANIFEST}: ${skill.name} ${message}`,
      files: [SKILLS_MANIFEST, SETTINGS, snapshotManifestOf(skill.name), ...(skill.calledFrom ? [skill.calledFrom] : [])],
    });
  };
  const marketplaces = enabledMarketplaces(repo);
  const pluginSkills = new Map(
    skills.filter((skill) => skill.kind === PLUGIN_KIND).map((skill) => [skill.name, skill]),
  );
  const enabled = (skill: SkillEntry): boolean => marketplaces.has(skill.source ?? '');
  const builtIns = new Set(repo.knownExternal.slashCommands);
  const calledMarketplaces = new Set<string>();

  for (const skill of skills) {
    const isPlugin = skill.kind === PLUGIN_KIND;
    const allowed = isPlugin ? PLUGIN_CATEGORIES : REPO_CATEGORIES;
    if (!allowed.includes(skill.category ?? '')) {
      report(skill, `needs a category: ${allowed.join(' or ')}`);
    }
    const hasSnapshot = repo.files.has(snapshotManifestOf(skill.name));
    if (skill.category === 'adopted' && !hasSnapshot && !COMMIT.test(skill.fork?.commit ?? '')) {
      report(
        skill,
        `is adopted and has neither ${snapshotManifestOf(skill.name)} nor a fork with its upstream commit`,
      );
    }
    if (hasSnapshot && skill.category !== 'adopted') {
      report(skill, 'has an upstream snapshot and is not recorded as adopted');
    }
    for (const name of skill.calls ?? []) {
      const plugin = pluginSkills.get(name);
      if (plugin && enabled(plugin)) calledMarketplaces.add(plugin.source ?? '');
      else if (plugin || !builtIns.has(name)) {
        report(
          skill,
          `calls "${name}", which does not exist: it is no knownExternal.slashCommands entry and no skill of a plugin enabled in ${SETTINGS}`,
        );
      }
    }
    if (skill.calledFrom !== undefined) {
      const named = repo.files.has(skill.calledFrom) && repo.read(skill.calledFrom).includes(`\`${skill.name}\``);
      if (named) calledMarketplaces.add(skill.source ?? '');
      else report(skill, `is recorded as called from ${skill.calledFrom}, which does not name it`);
    }
  }

  for (const skill of pluginSkills.values()) {
    if (skill.category !== 'called') continue;
    if (!enabled(skill)) {
      report(skill, `is recorded as called and no plugin from "${skill.source}" is enabled in ${SETTINGS}`);
    } else if (!calledMarketplaces.has(skill.source ?? '')) {
      report(skill, `is recorded as called and nothing calls a skill of its plugin: record it as installed-only`);
    }
  }
  return problems;
}

/** Problems with adopted, called and installed-only skills, each with the files that cause it. */
export function findOutsideSkillProblems(repo: RepoSnapshot, root: string): Problem[] {
  const problems = [...repo.files]
    .filter((file) => SNAPSHOT_MANIFEST.test(file))
    .sort()
    .flatMap((file) => snapshotProblems(repo, root, file));
  if (!repo.files.has(SKILLS_MANIFEST)) return problems;
  const manifest = JSON.parse(repo.read(SKILLS_MANIFEST)) as { skills?: SkillEntry[] };
  return manifest.skills ? [...problems, ...categoryProblems(repo, manifest.skills)] : problems;
}

export const OUTSIDE_SKILLS_FOOTER = (count: number): string =>
  `${count} problem(s) with outside skills. A snapshot changes only by replacing it from upstream with its hash; our text goes in the wrapper.\n`;
