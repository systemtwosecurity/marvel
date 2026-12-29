import type { RepoSnapshot } from './refs';

export const STAGES_MANIFEST = 'tools/agent-skills/stages.json';
const ALWAYS = 'always';
const NEXT_LINE = /^Next:/;
const SKILL_SPAN = /`([a-z][a-z0-9-]*)`/g;

interface Stage {
  skill: string;
  /** `always`, or the condition under which the orchestrator runs the stage. */
  when: string;
}

interface Entry {
  skill: string;
}

interface StagesManifest {
  orchestrator: string;
  stages: Stage[];
  entries?: Entry[];
  /** The skills a project passes through before its first ticket is planned, in order. */
  projectFlow?: Entry[];
}

const skillFile = (skill: string): string => `.claude/skills/${skill}/SKILL.md`;
const list = (skills: readonly string[]): string => (skills.length > 0 ? skills.join(', ') : 'no skill');

/**
 * What a stage hands to: the stage after it, and past each stage that can be skipped, the one
 * after that. The last stage hands to nothing.
 */
function handoff(stages: readonly Stage[], index: number): string[] {
  const next: string[] = [];
  for (const stage of stages.slice(index + 1)) {
    next.push(stage.skill);
    if (stage.when === ALWAYS) break;
  }
  return next;
}

/**
 * Each flow skill tells the agent to end its message with the step it finished, numbered from the
 * manifest, so a reordered manifest fails until the numbers follow.
 */
function findClosingDrift(repo: RepoSnapshot, manifest: StagesManifest): string[] {
  const expected: { skill: string; line: string }[] = [];
  for (const flow of [manifest.stages, manifest.projectFlow ?? []]) {
    flow.forEach(({ skill }, index) =>
      expected.push({ skill, line: `Step ${index + 1} of ${flow.length} done: ${skill}. Next: ` }),
    );
  }
  expected.push({ skill: manifest.orchestrator, line: `Step <n> of ${manifest.stages.length} done: <stage skill>. Next: ` });
  const stageSkills = new Set(manifest.stages.map((stage) => stage.skill));

  return expected.flatMap(({ skill, line }) => {
    const file = skillFile(skill);
    if (!repo.files.has(file)) {
      return stageSkills.has(skill) ? [] : [`${STAGES_MANIFEST}:1: skill "${skill}" does not exist\n`];
    }
    // The markdown formatter may wrap inside the code span.
    if (repo.read(file).replace(/\s+/g, ' ').includes(`\`${line}`)) return [];
    return [`${file}:1: no closing line \`${line}...\`; ${STAGES_MANIFEST} numbers it\n`];
  });
}

/** One line per skill whose "Next:" line or closing line disagrees with the stage manifest. */
export function findStageDrift(repo: RepoSnapshot): string[] {
  if (!repo.files.has(STAGES_MANIFEST)) return [`${STAGES_MANIFEST}:1: the stage manifest does not exist\n`];
  const manifest = JSON.parse(repo.read(STAGES_MANIFEST)) as StagesManifest;
  const stageSkills = new Set(manifest.stages.map((stage) => stage.skill));
  // A stage's line may mention the orchestrator, whose rule decides a conditional stage. Only an
  // entry hands to it.
  const handsTo = new Set([manifest.orchestrator, ...stageSkills]);

  const expected = new Map<string, { next: string[]; known: ReadonlySet<string> }>();
  manifest.stages.forEach((stage, index) =>
    expected.set(stage.skill, { next: handoff(manifest.stages, index), known: stageSkills }),
  );
  for (const entry of manifest.entries ?? []) {
    expected.set(entry.skill, { next: [manifest.orchestrator], known: handsTo });
  }

  const findings: string[] = [];
  for (const [skill, { next, known }] of expected) {
    const file = skillFile(skill);
    if (!repo.files.has(file)) {
      findings.push(`${STAGES_MANIFEST}:1: skill "${skill}" does not exist\n`);
      continue;
    }
    const lines = repo.read(file).split('\n');
    const index = lines.findIndex((line) => NEXT_LINE.test(line));
    if (index === -1) {
      findings.push(`${file}:1: no "Next:" line; ${STAGES_MANIFEST} says ${list(next)} comes next\n`);
      continue;
    }
    const named = [...lines[index].matchAll(SKILL_SPAN)].map((match) => match[1]).filter((name) => known.has(name));
    if (named.join() !== next.join()) {
      findings.push(
        `${file}:${index + 1}: "Next:" names ${list(named)}; ${STAGES_MANIFEST} says ${list(next)} comes next\n`,
      );
    }
  }
  return [...findings, ...findClosingDrift(repo, manifest)];
}
