/**
 * Self-correcting MARVEL.md tables.
 *
 * Three tables in `marvel/MARVEL.md` are mechanically derivable from source, and
 * a hand-maintained copy would drift from it. This module regenerates each table
 * from its source of truth and a sibling test asserts the committed file matches
 * — so a hook/skill/pack change that forgets the doc fails CI instead of rotting
 * silently.
 *
 * Sources of truth:
 *   - hooks  → `HOOK_HANDLERS` (registry.ts) + `LIFECYCLE_HOOK_KEYS`, described by `HOOK_CATALOG`
 *   - skills → the SKILL.md frontmatter of each skill `listedInMarvelDoc` names in
 *     `tools/agent-skills/manifest.json`. The list is explicit because a name's prefix alone does not
 *     tell MARVEL's own workflow skills from a repository's other skills.
 *   - packs  → `marvel/packs/<name>/pack.json` `description`
 *
 * Write mode (`scripts/gen-marvel-docs.ts`) fills the marker blocks; the test runs
 * the same generators in check mode. Edit the SOURCE, then run that
 * script — never hand-edit between the markers.
 */

import * as fs from "fs";
import * as path from "path";
import { HOOK_HANDLERS } from "../hooks/registry";
import { findProjectRoot } from "../guardrails/pack-loader";
import { frontmatterField } from "./frontmatter";

export type HookTier = "active" | "observe-only" | "lifecycle";

/**
 * State-bearing hooks wired at CLI/daemon entry points rather than the stateless
 * `HOOK_HANDLERS` map (registry.ts documents the omission). Listed here so the
 * generated table reflects the full set of subscribed events.
 */
export const LIFECYCLE_HOOK_KEYS = [
  "session-start",
  "session-end",
  "pre-compact",
] as const;

/**
 * Doc metadata for every hook. Keys MUST equal `HOOK_HANDLERS` ∪ `LIFECYCLE_HOOK_KEYS`
 * (pinned by docs-generator.spec.ts) — add a handler and the coherence test forces
 * you to classify + describe it here, which is what keeps the table honest.
 */
export const HOOK_CATALOG: Record<string, { tier: HookTier; purpose: string }> = {
  // Active — actually shape Claude Code behavior.
  "user-prompt-submit": { tier: "active", purpose: "Captures every user message and flags corrections for the learning loop." },
  "pre-tool-use": { tier: "active", purpose: "Runs the Bash gate, which can deny a command, and injects lesson text before an Edit/Write or a Bash command." },
  "post-tool-use": { tier: "active", purpose: "Records tool outcomes into the session trace." },
  "format-lint": { tier: "active", purpose: "Auto-fixes formatting (oxfmt/oxlint/ruff) after an Edit/Write." },
  stop: { tier: "active", purpose: "Writes the run's outcome and policy telemetry and shows the user a status nudge. Never blocks." },
  "permission-request": { tier: "active", purpose: "The permission gate: answers a permission request for a Bash, MCP or other tool call with allow, ask or deny." },
  "post-tool-use-failure": { tier: "active", purpose: "Records a failed tool call and injects the lessons whose failure trigger matches a failed Bash command." },
  promote: { tier: "active", purpose: "Reports the captured corrections that are candidates for promotion to a lesson. Called by `cli.ts promote`, not by a Claude Code event." },
  "subagent-start": { tier: "active", purpose: "Preloads agent_type-relevant pack lessons into a launching subagent." },
  "subagent-stop": { tier: "active", purpose: "Records a subagent's completion + terminal outcome signal." },
  notification: { tier: "active", purpose: "Handles Claude Code notifications." },
  "teammate-idle": { tier: "active", purpose: "Reacts to an idle teammate in agent-teams mode." },
  "task-completed": { tier: "active", purpose: "Records a completed task." },

  // Observe-only — log a structured event and return {} (data for future handlers).
  "post-tool-batch": { tier: "observe-only", purpose: "Records a per-batch outcome signal (tool mix + edit flag) to a durable log." },
  "config-change": { tier: "observe-only", purpose: "Logs Claude Code configuration changes." },
  "cwd-changed": { tier: "observe-only", purpose: "Logs working-directory changes." },
  elicitation: { tier: "observe-only", purpose: "Logs an elicitation prompt." },
  "elicitation-result": { tier: "observe-only", purpose: "Logs an elicitation response." },
  "file-changed": { tier: "observe-only", purpose: "Logs external file changes." },
  "instructions-loaded": { tier: "observe-only", purpose: "Logs CLAUDE.md / instruction loads." },
  "permission-denied": { tier: "observe-only", purpose: "Logs a denied permission." },
  "post-compact": { tier: "observe-only", purpose: "Logs a context-compaction event." },
  "stop-failure": { tier: "observe-only", purpose: "Logs a Stop-hook failure." },
  "task-created": { tier: "observe-only", purpose: "Logs a task creation." },
  // worktree-create / worktree-remove are handled by the shell entry point
  // (marvel-hook.sh -> scripts/agent-worktree.sh), not this JSON daemon — their
  // stdout is a bare worktree path, not JSON. Intentionally absent here.

  "user-prompt-expansion": { tier: "active", purpose: "Blocks a typed planning or building command in an unfinished marvel-project." },

  // Lifecycle — state-bearing entry points (see LIFECYCLE_HOOK_KEYS).
  "session-start": { tier: "lifecycle", purpose: "Creates the run directory and injects the session context; after a compaction, injects it again." },
  "session-end": { tier: "lifecycle", purpose: "Marks the run ended, archives its guidance and rewrites the lesson utility ledger." },
  "pre-compact": { tier: "lifecycle", purpose: "Clears the record of which lessons were shown, so they can be injected again after the compaction." },
};

const TIER_RANK: Record<HookTier, number> = { active: 0, "observe-only": 1, lifecycle: 2 };

/** Every hook key MARVEL knows about — the runtime registry plus lifecycle entry points. */
export function allHookKeys(): string[] {
  return [...Object.keys(HOOK_HANDLERS), ...LIFECYCLE_HOOK_KEYS];
}

/**
 * Escape a cell value so it can't break the markdown table. Backslashes are
 * escaped BEFORE the pipe, so a literal `\` in the input can't combine with the
 * `\` we add for a pipe into an ambiguous/incomplete escape.
 */
export function cell(value: string): string {
  return value
    .replace(/\r?\n/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .trim();
}

/** First sentence of a description, for compact table cells. */
function firstSentence(text: string): string {
  const normalized = text.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
  const dot = normalized.indexOf(". ");
  return dot === -1 ? normalized : normalized.slice(0, dot + 1);
}

export function generateHookTable(): string {
  const rows = allHookKeys()
    .map((key) => {
      const meta = HOOK_CATALOG[key];
      if (!meta) throw new Error(`HOOK_CATALOG is missing an entry for hook "${key}"`);
      return { key, ...meta };
    })
    .sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier] || a.key.localeCompare(b.key));

  const counts = rows.reduce<Record<HookTier, number>>(
    (acc, r) => ((acc[r.tier] += 1), acc),
    { active: 0, "observe-only": 0, lifecycle: 0 },
  );

  const lines = [
    `MARVEL registers **${rows.length}** hooks — ${counts.active} active, ` +
      `${counts["observe-only"]} observe-only, and ${counts.lifecycle} state-bearing lifecycle ` +
      `entry points. Active hooks shape behavior; observe-only hooks log an event and return \`{}\`.`,
    "",
    "| Hook | Tier | Purpose |",
    "| ---- | ---- | ------- |",
    ...rows.map((r) => `| \`${r.key}\` | ${r.tier} | ${cell(r.purpose)} |`),
  ];
  return lines.join("\n");
}

export function generateSkillTable(root: string = findProjectRoot()): string {
  const skillsDir = path.join(root, ".claude", "skills");
  const manifest = JSON.parse(
    fs.readFileSync(path.join(root, "tools", "agent-skills", "manifest.json"), "utf-8"),
  ) as { listedInMarvelDoc?: string[] };
  const names = [...(manifest.listedInMarvelDoc ?? [])].sort((a, b) => a.localeCompare(b));

  const rows = names.map((name) => {
    const md = fs.readFileSync(path.join(skillsDir, name, "SKILL.md"), "utf-8");
    const desc = frontmatterField(md, "description") ?? "";
    return `| \`/${name}\` | ${cell(firstSentence(desc))} |`;
  });

  return [
    `MARVEL ships **${names.length}** skills — Claude exposes them as slash-invocations; ` +
      "Codex uses the mirrored `.agents/skills` copies.",
    "",
    "| Skill | Description |",
    "| ----- | ----------- |",
    ...rows,
  ].join("\n");
}

export function generatePackTable(root: string = findProjectRoot()): string {
  const packsDir = path.join(root, "marvel", "packs");
  const names = fs
    .readdirSync(packsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("_") && !e.name.startsWith("."))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  const rows = names.map((name) => {
    const raw = fs.readFileSync(path.join(packsDir, name, "pack.json"), "utf-8");
    const desc = (JSON.parse(raw) as { description?: string }).description ?? "";
    return `| \`${name}\` | ${cell(desc)} |`;
  });

  return [
    `MARVEL ships **${names.length}** knowledge packs:`,
    "",
    "| Pack | Purpose |",
    "| ---- | ------- |",
    ...rows,
  ].join("\n");
}

/** The generated blocks, keyed by marker name. */
export function generatedBlocks(root: string = findProjectRoot()): Record<string, string> {
  return {
    hooks: generateHookTable(),
    skills: generateSkillTable(root),
    packs: generatePackTable(root),
  };
}

export function marvelDocPath(root: string = findProjectRoot()): string {
  return path.join(root, "marvel", "MARVEL.md");
}

function blockRegex(name: string): RegExp {
  // Captures: [1] START marker line, [2] inner body, [3] END marker line.
  return new RegExp(
    `(<!-- MARVEL:GEN ${name} START[\\s\\S]*?-->)([\\s\\S]*?)(<!-- MARVEL:GEN ${name} END -->)`,
  );
}

/**
 * Replace one marker block's inner body with `generated`. The replacement is a
 * FUNCTION, not a string, so a `$` in a generated description (e.g. `$5`, `$&`,
 * `$$`) is written literally rather than interpreted as a `$n` replacement pattern.
 */
export function replaceBlock(markdown: string, name: string, generated: string): string {
  const re = blockRegex(name);
  if (!re.test(markdown)) throw new Error(`MARVEL.md is missing the "${name}" generated-block markers`);
  return markdown.replace(re, (_match, start: string, _body: string, end: string) => `${start}\n\n${generated}\n\n${end}`);
}

/** Replace each marker block's inner body with freshly generated content. */
export function applyGeneratedBlocks(markdown: string, root: string = findProjectRoot()): string {
  let out = markdown;
  for (const [name, generated] of Object.entries(generatedBlocks(root))) {
    out = replaceBlock(out, name, generated);
  }
  return out;
}

export interface StaleBlock {
  name: string;
  expected: string;
  actual: string;
}

/** Marker blocks whose committed body differs from freshly generated content. */
export function findStaleBlocks(markdown: string, root: string = findProjectRoot()): StaleBlock[] {
  const blocks = generatedBlocks(root);
  const stale: StaleBlock[] = [];
  for (const [name, generated] of Object.entries(blocks)) {
    const m = markdown.match(blockRegex(name));
    if (!m) {
      stale.push({ name, expected: generated, actual: "<missing markers>" });
      continue;
    }
    const actual = m[2].trim();
    if (actual !== generated.trim()) stale.push({ name, expected: generated, actual });
  }
  return stale;
}
