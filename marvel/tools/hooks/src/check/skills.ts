/**
 * `check skills`: the skills manifest, each skill's frontmatter, and the Codex mirror in
 * `.agents/skills`, which is generated from `.claude/skills`. With the write flag it regenerates
 * the mirror first, then checks. A manifest whose `roots.codex` is null keeps no mirror.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'fs';
import { dirname, join, relative, sep } from 'path';

export const WRITE_FLAG = '--write';

const MANIFEST = 'tools/agent-skills/manifest.json';
const SKILL_FILE = 'SKILL.md';
const SYNC_COMMAND = 'marvel/tools/hooks/scripts/marvel check skills --write';
const EXTERNAL_PLUGIN = 'external-plugin';
const CONVERTED_COMMAND = 'converted-command';
const CONVERTED_WORKFLOW = 'references/workflow.md';
const SKILL_NAME = /^[a-z0-9][a-z0-9-]*$/;
const CLAUDE_ONLY_FRONTMATTER: ReadonlySet<string> = new Set([
  'allowed-tools',
  'argument-hint',
  'disable-model-invocation',
]);

const claudeCommandNote = (skill: string): string =>
  `- Use \`/${skill}\` as before; this skill replaces the removed \`.claude/commands/${skill}.md\` command file.`;
const codexCommandNotes = (skill: string): string =>
  [
    `- Invoke this skill by naming \`${skill}\` or \`$${skill}\` in Codex.`,
    '- Use `apply_patch` for file edits.',
    '- Claude command-time shell injection is not available; run any preflight commands explicitly and inspect their output.',
    '- Use Codex subagents only when the user explicitly asks for delegated or parallel agent work.',
  ].join('\n');
const CLAUDE_WORKFLOW_NOTE = 'This is the converted Claude command workflow.';
const CODEX_WORKFLOW_NOTE =
  'Codex-specific runtime adaptations live in `../SKILL.md`; follow those notes when they conflict with legacy Claude\nwording below.';

type RuntimeSpecificFile = string | { path?: unknown; reason?: unknown };

interface SkillEntry {
  name: string;
  kind?: string;
  runtimeSpecificFiles?: RuntimeSpecificFile[];
}

interface Manifest {
  roots?: { claude?: string; codex?: string | null; removedClaudeCommands?: string };
  /** False when the skill root also holds skills this manifest does not own. Defaults to true. */
  exhaustive?: boolean;
  skills?: SkillEntry[];
}

export interface SkillsResult {
  output: string;
  ok: boolean;
}

function listDirs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/** Every file under `dir`, relative to it, with forward slashes. */
function listFiles(dir: string, base = dir): string[] {
  if (!existsSync(dir)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(full, base));
    else if (entry.isFile()) files.push(relative(base, full).split(sep).join('/'));
  }
  return files.sort();
}

type Frontmatter = { ok: true; fields: Record<string, string> } | { ok: false; error: string };

function parseFrontmatter(text: string): Frontmatter {
  if (!text.startsWith('---\n')) return { ok: false, error: 'missing opening YAML frontmatter fence' };
  const end = text.indexOf('\n---', 4);
  if (end === -1) return { ok: false, error: 'missing closing YAML frontmatter fence' };

  const fields: Record<string, string> = {};
  let currentKey: string | null = null;
  for (const line of text.slice(4, end).trim().split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (/^\s+/.test(line) && currentKey !== null) {
      fields[currentKey] = `${fields[currentKey]} ${line.trim()}`.trim();
      continue;
    }
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    fields[match[1]] = value;
    currentKey = match[1];
  }
  return { ok: true, fields };
}

function withoutClaudeOnlyFrontmatter(text: string): string {
  if (!text.startsWith('---\n')) return text;
  const end = text.indexOf('\n---', 4);
  if (end === -1) return text;
  const kept: string[] = [];
  let dropping = false;
  for (const line of text.slice(4, end).split('\n')) {
    const key = /^([A-Za-z0-9_-]+):/.exec(line)?.[1];
    if (key !== undefined) dropping = CLAUDE_ONLY_FRONTMATTER.has(key);
    if (!dropping) kept.push(line);
  }
  return `---\n${kept.join('\n')}${text.slice(end)}`;
}

/** Only SKILL.md and a converted command's workflow differ between runtimes; every other file is copied byte for byte. */
function codexContent(skill: SkillEntry, file: string, source: Buffer): Buffer {
  const isSkillFile = file === SKILL_FILE;
  const isConvertedWorkflow = skill.kind === CONVERTED_COMMAND && file === CONVERTED_WORKFLOW;
  if (!isSkillFile && !isConvertedWorkflow) return source;

  let text = source.toString('utf8');
  if (isSkillFile) {
    text = withoutClaudeOnlyFrontmatter(text);
    if (skill.kind === CONVERTED_COMMAND) {
      text = text.replace(claudeCommandNote(skill.name), () => codexCommandNotes(skill.name));
    }
  } else {
    text = text.replace(CLAUDE_WORKFLOW_NOTE, () => CODEX_WORKFLOW_NOTE);
  }
  return Buffer.from(text, 'utf8');
}

function sameList(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && actual.every((value, index) => value === expected[index]);
}

function difference(actual: readonly string[], expected: readonly string[]): { extra: string[]; missing: string[] } {
  const actualSet = new Set(actual);
  const expectedSet = new Set(expected);
  return {
    extra: actual.filter((value) => !expectedSet.has(value)),
    missing: expected.filter((value) => !actualSet.has(value)),
  };
}

function runtimeSpecificFiles(skill: SkillEntry): Set<string> {
  return new Set(
    (skill.runtimeSpecificFiles ?? []).map((entry) => (typeof entry === 'string' ? entry : String(entry.path))),
  );
}

interface GeneratedFile {
  sourcePath: string;
  content: Buffer;
}

function generatedCodexFiles(skill: SkillEntry, claudeSkillRoot: string): Map<string, GeneratedFile> {
  const kept = runtimeSpecificFiles(skill);
  const generated = new Map<string, GeneratedFile>();
  for (const file of listFiles(claudeSkillRoot)) {
    if (kept.has(file)) continue;
    const sourcePath = join(claudeSkillRoot, file);
    generated.set(file, { sourcePath, content: codexContent(skill, file, readFileSync(sourcePath)) });
  }
  return generated;
}

function removeEmptyDirs(dir: string): void {
  for (const name of listDirs(dir)) {
    const child = join(dir, name);
    removeEmptyDirs(child);
    if (readdirSync(child).length === 0) rmdirSync(child);
  }
}

/** Regenerates one skill's mirror and returns how many files it wrote or removed. */
function writeCodexSkill(skill: SkillEntry, claudeSkillRoot: string, codexSkillRoot: string): number {
  const kept = runtimeSpecificFiles(skill);
  const generated = generatedCodexFiles(skill, claudeSkillRoot);
  let changed = 0;
  for (const [file, { sourcePath, content }] of generated) {
    const target = join(codexSkillRoot, file);
    if (existsSync(target) && readFileSync(target).equals(content)) continue;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, { mode: statSync(sourcePath).mode });
    changed += 1;
  }
  for (const file of listFiles(codexSkillRoot)) {
    if (generated.has(file) || kept.has(file)) continue;
    rmSync(join(codexSkillRoot, file));
    changed += 1;
  }
  removeEmptyDirs(codexSkillRoot);
  return changed;
}

/** Checks the manifest, frontmatter and mirror under `root`; with `write`, regenerates the mirror first. */
export function skillsCheck(root: string, write: boolean): SkillsResult {
  const rel = (path: string): string => relative(root, path).split(sep).join('/');
  const errors: string[] = [];

  if (!existsSync(join(root, MANIFEST))) {
    return { output: `Missing ${MANIFEST}\n`, ok: false };
  }
  const manifest = JSON.parse(readFileSync(join(root, MANIFEST), 'utf8')) as Manifest;
  const claudeRoot = join(root, manifest.roots?.claude ?? '.claude/skills');
  const codexRoot = manifest.roots?.codex === null ? null : join(root, manifest.roots?.codex ?? '.agents/skills');
  const removedCommandsRoot = join(root, manifest.roots?.removedClaudeCommands ?? '.claude/commands');
  const skills = manifest.skills ?? [];
  const skillNames = skills.map((skill) => skill.name).sort();

  if (skillNames.length === 0) errors.push(`${MANIFEST} must list at least one skill`);
  for (const duplicate of skillNames.filter((name, index) => skillNames.indexOf(name) !== index)) {
    errors.push(`${MANIFEST} lists duplicate skill "${duplicate}"`);
  }
  for (const name of skillNames.filter((name) => !SKILL_NAME.test(name))) {
    errors.push(`${MANIFEST} has invalid skill name "${name}"`);
  }
  for (const skill of skills) {
    for (const entry of skill.runtimeSpecificFiles ?? []) {
      if (typeof entry === 'string') continue;
      if (typeof entry?.path !== 'string' || !entry.path || !entry.reason) {
        errors.push(`${MANIFEST}: ${skill.name} runtimeSpecificFiles entries must be a path or { "path", "reason" }`);
      }
    }
  }

  if (manifest.exhaustive !== false && existsSync(removedCommandsRoot)) {
    for (const entry of readdirSync(removedCommandsRoot, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        errors.push(
          `Legacy Claude command file is not allowed after skill conversion: ${rel(join(removedCommandsRoot, entry.name))}`,
        );
      }
    }
  }

  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  // A plugin skill lives in the plugin's marketplace folder for Claude; only its Codex mirror is in the repo.
  const isExternalPlugin = (name: string): boolean => byName.get(name)?.kind === EXTERNAL_PLUGIN;
  const repoSkillNames = skillNames.filter((name) => !isExternalPlugin(name));

  let written = 0;
  if (write && codexRoot !== null && errors.length === 0) {
    for (const name of repoSkillNames) {
      // Generating from a missing SKILL.md would delete the whole mirror; the check below reports it instead.
      if (!existsSync(join(claudeRoot, name, SKILL_FILE))) continue;
      written += writeCodexSkill(byName.get(name) as SkillEntry, join(claudeRoot, name), join(codexRoot, name));
    }
  }

  const roots: Array<[string, string[], string[]]> = [
    ['Claude', listDirs(claudeRoot), repoSkillNames],
    ...(codexRoot === null ? [] : [['Codex', listDirs(codexRoot), skillNames] as [string, string[], string[]]]),
  ];
  for (const [runtime, dirs, expected] of roots) {
    if (sameList(dirs, expected)) continue;
    const { extra, missing } = difference(dirs, expected);
    if (extra.length > 0 && manifest.exhaustive !== false) errors.push(`${runtime} skill root has skills missing from manifest: ${extra.join(', ')}`);
    if (missing.length > 0) errors.push(`${runtime} skill root is missing manifest skills: ${missing.join(', ')}`);
  }

  const checkFrontmatter = (runtime: 'claude' | 'codex', name: string, skillFile: string): void => {
    if (!existsSync(skillFile)) {
      errors.push(`${runtime} skill ${name} is missing ${rel(skillFile)}`);
      return;
    }
    const parsed = parseFrontmatter(readFileSync(skillFile, 'utf8'));
    if (!parsed.ok) {
      errors.push(`${rel(skillFile)}: ${parsed.error}`);
      return;
    }
    if (!parsed.fields.name) {
      errors.push(`${rel(skillFile)}: frontmatter is missing required name`);
    } else if (parsed.fields.name !== name) {
      errors.push(`${rel(skillFile)}: frontmatter name "${parsed.fields.name}" must match directory "${name}"`);
    }
    if (!parsed.fields.description) errors.push(`${rel(skillFile)}: frontmatter is missing required description`);
    if (runtime === 'codex') {
      for (const key of Object.keys(parsed.fields).filter((field) => CLAUDE_ONLY_FRONTMATTER.has(field))) {
        errors.push(`${rel(skillFile)}: Codex skill frontmatter must not include Claude-only key "${key}"`);
      }
    }
  };

  for (const name of skillNames) {
    const skill = byName.get(name) ?? { name };
    const claudeSkillRoot = join(claudeRoot, name);
    if (skill.kind !== EXTERNAL_PLUGIN) checkFrontmatter('claude', name, join(claudeSkillRoot, SKILL_FILE));
    if (codexRoot === null) continue;
    const codexSkillRoot = join(codexRoot, name);
    checkFrontmatter('codex', name, join(codexSkillRoot, SKILL_FILE));
    if (skill.kind === EXTERNAL_PLUGIN) continue;

    const kept = runtimeSpecificFiles(skill);
    const supportFiles = (dir: string): string[] =>
      listFiles(dir).filter((file) => file !== SKILL_FILE && !kept.has(file));
    const claudeFiles = supportFiles(claudeSkillRoot);
    const codexFiles = supportFiles(codexSkillRoot);
    if (!sameList(claudeFiles, codexFiles)) {
      const { extra, missing } = difference(codexFiles, claudeFiles);
      if (extra.length > 0) errors.push(`${name}: Codex has support files missing from Claude: ${extra.join(', ')}`);
      if (missing.length > 0) errors.push(`${name}: Claude has support files missing from Codex: ${missing.join(', ')}`);
    }

    for (const [file, { sourcePath, content }] of generatedCodexFiles(skill, claudeSkillRoot)) {
      const mirrorPath = join(codexSkillRoot, file);
      if (existsSync(mirrorPath) && !readFileSync(mirrorPath).equals(content)) {
        errors.push(
          `${rel(mirrorPath)} differs from what ${rel(sourcePath)} generates: edit the Claude copy, then run \`${SYNC_COMMAND}\``,
        );
      }
    }
  }

  if (errors.length > 0) {
    return {
      output: `Agent skill reconciliation failed:\n\n${errors.map((error) => `- ${error}\n`).join('')}`,
      ok: false,
    };
  }
  const wrote = write ? `Wrote ${written} generated Codex skill file change(s).\n` : '';
  return { output: `${wrote}Agent skill reconciliation passed for ${skillNames.length} skills.\n`, ok: true };
}
