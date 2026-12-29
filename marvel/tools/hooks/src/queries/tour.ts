/**
 * `marvel tour` and `marvel explain <pack>` query renderers.
 *
 * Used by /marvel-tour and /marvel-explain slash commands. Outputs Markdown
 * intended to be displayed verbatim in the conversation, capped at ~4 KB so it
 * stays cheap to inject.
 */

import * as fs from "fs";
import * as path from "path";
import { findMarvelRoot } from "../lib/paths";
import { loadAllPacks } from "../guardrails/pack-loader";

const MAX_TOUR_BYTES = 4096;
const MAX_EXPLAIN_BYTES = 3072;

interface InjectionTotals {
  perPack: Record<string, number>;
}

function readInjectionTotals(marvelRoot: string): InjectionTotals {
  const totals: Record<string, number> = {};
  const runsDir = path.join(marvelRoot, "runs");
  if (!fs.existsSync(runsDir)) return { perPack: totals };
  let entries: string[];
  try {
    entries = fs.readdirSync(runsDir);
  } catch {
    return { perPack: totals };
  }
  // Take up to 50 most-recent runs to keep this cheap. Sort by mtime, not
  // name — branch-prefixed run dirs (e.g. `feat-x--…`, `main--…`) interleave
  // alphabetically across branches, so a name-sort + slice would silently
  // skip the most recent runs whenever a later branch sorts before main.
  const recent = entries
    .map((id) => {
      try {
        return { id, mtime: fs.statSync(path.join(runsDir, id)).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((e): e is { id: string; mtime: number } => e !== null)
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, 50)
    .map((e) => e.id);
  for (const id of recent) {
    const runJson = path.join(runsDir, id, "run.json");
    if (!fs.existsSync(runJson)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(runJson, "utf8")) as {
        packInjectionCounts?: Record<string, number>;
      };
      const counts = raw.packInjectionCounts ?? {};
      for (const [pack, n] of Object.entries(counts)) {
        totals[pack] = (totals[pack] ?? 0) + (n ?? 0);
      }
    } catch {
      /* skip */
    }
  }
  return { perPack: totals };
}

function clampMarkdown(md: string, max: number): string {
  if (Buffer.byteLength(md, "utf8") <= max) return md;
  // Truncate at line boundary
  const lines = md.split("\n");
  let acc = "";
  for (const line of lines) {
    if (Buffer.byteLength(acc + line + "\n…\n_(truncated)_\n", "utf8") > max) break;
    acc += line + "\n";
  }
  return acc + "…\n_(truncated)_\n";
}

export async function renderTour(): Promise<string> {
  const marvelRoot = findMarvelRoot();
  if (!marvelRoot) {
    return "MARVEL root not found. Run from inside a repo with `marvel/packs/`.";
  }

  const { packs } = await loadAllPacks();
  const totals = readInjectionTotals(marvelRoot);

  const lines: string[] = [];
  lines.push("# MARVEL tour");
  lines.push("");
  lines.push(
    `Lessons live in \`marvel/packs/\`. There are **${packs.length}** packs active in this repo.`
  );
  lines.push("");
  lines.push("Core commands:");
  lines.push("- `/marvel-status` — current run, recent activity, hot packs");
  lines.push("- `/marvel-explain <pack>` — what a pack covers and which lessons it surfaces");
  lines.push("- `/marvel-lessons <pack>` — full lesson bodies for a pack");
  lines.push("- `/marvel-why` — explain why lessons were injected on the last file edit");
  lines.push("- `/marvel-teach` — add a lesson manually");
  lines.push("- `/marvel-reflect` — promote captured guidance into lessons");
  lines.push("");
  lines.push("Packs (sorted by recent injection volume):");
  lines.push("");

  const sorted = [...packs].sort((a, b) => {
    const ta = totals.perPack[a.name] ?? 0;
    const tb = totals.perPack[b.name] ?? 0;
    return tb - ta;
  });

  for (const pack of sorted) {
    const lessonCount = pack.lessons.length;
    const injCount = totals.perPack[pack.name] ?? 0;
    const desc = pack.metadata.description ?? "";
    lines.push(`- **${pack.name}** _(${lessonCount} lessons, ${injCount} recent injections)_ — ${desc}`);
  }

  lines.push("");
  lines.push("Run `/marvel-explain <pack>` to drill into any pack.");
  return clampMarkdown(lines.join("\n"), MAX_TOUR_BYTES);
}

interface LessonRow {
  title?: string;
  description?: string;
  actionable?: string;
  timestamp?: string;
  last_validated_at?: string;
  valid_until?: string;
}

function readLessons(file: string): LessonRow[] {
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  const out: LessonRow[] = [];
  for (const line of lines) {
    try {
      out.push(JSON.parse(line) as LessonRow);
    } catch {
      /* skip malformed */
    }
  }
  return out;
}

function readGuardrailRules(file: string): string[] {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, "utf8");
  const headers: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^##\s+RULE:\s*(.+)$/i.exec(line.trim());
    if (m) headers.push(m[1].trim());
  }
  return headers;
}

export async function renderExplain(packName: string): Promise<string> {
  const marvelRoot = findMarvelRoot();
  if (!marvelRoot) {
    return "MARVEL root not found.";
  }
  if (!packName) {
    const { packs } = await loadAllPacks();
    return [
      "Usage: `/marvel-explain <pack>`",
      "",
      "Available packs:",
      ...packs.map((p) => `- \`${p.name}\``),
    ].join("\n");
  }

  const packDir = path.join(marvelRoot, "packs", packName);
  if (!fs.existsSync(packDir)) {
    return `Pack \`${packName}\` not found at \`${path.relative(process.cwd(), packDir)}\`.`;
  }

  const metaPath = path.join(packDir, "pack.json");
  if (!fs.existsSync(metaPath)) {
    return `Pack \`${packName}\` is missing pack.json.`;
  }

  let meta: Record<string, unknown> = {};
  try {
    meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>;
  } catch {
    return `Pack \`${packName}\` has malformed pack.json.`;
  }

  const lessons = readLessons(path.join(packDir, "lessons.jsonl"));
  const rules = readGuardrailRules(path.join(packDir, "guardrails.md"));
  const totals = readInjectionTotals(marvelRoot);
  const injCount = totals.perPack[packName] ?? 0;

  const applies = (meta.applies_to as Record<string, unknown> | undefined) ?? {};
  const sensitive = (meta.sensitive_paths as string[] | undefined) ?? [];
  const categories = (meta.categories as string[] | undefined) ?? [];
  const injectPolicy = (meta.inject_policy as string | undefined) ?? "relevance";
  const owner = typeof meta.owner === "string" ? meta.owner : "_unset_";
  const version = typeof meta.version === "string" ? meta.version : "_unset_";
  const description = typeof meta.description === "string" ? meta.description : "";

  const lines: string[] = [];
  lines.push(`# Pack: \`${packName}\``);
  lines.push("");
  lines.push(`**Owner:** ${owner}  •  **Version:** ${version}  •  **Inject policy:** \`${injectPolicy}\``);
  if (description) lines.push(`\n${description}\n`);
  if (categories.length) lines.push(`**Categories:** ${categories.map((c) => `\`${c}\``).join(", ")}`);
  const ext = (applies.extensions as string[] | undefined) ?? [];
  if (ext.length) lines.push(`**Extensions:** ${ext.map((e) => `\`${e}\``).join(", ")}`);
  if (sensitive.length) lines.push(`**Sensitive paths:** ${sensitive.slice(0, 5).map((s) => `\`${s}\``).join(", ")}${sensitive.length > 5 ? ` (+${sensitive.length - 5})` : ""}`);
  lines.push("");
  lines.push(`**Stats:** ${lessons.length} lesson${lessons.length === 1 ? "" : "s"}, ${injCount} recent injection${injCount === 1 ? "" : "s"} (last 50 runs).`);
  lines.push("");

  if (lessons.length > 0) {
    lines.push("**Top lessons (most recent):**");
    const sorted = [...lessons].sort((a, b) => (b.timestamp ?? "").localeCompare(a.timestamp ?? ""));
    for (const lesson of sorted.slice(0, 5)) {
      const title = lesson.title ?? "_(untitled)_";
      lines.push(`- ${title}`);
    }
    lines.push("");
  } else {
    lines.push("_No lessons in this pack yet. Use `/marvel-teach` to add one._");
    lines.push("");
  }

  if (rules.length > 0) {
    lines.push("**Guardrail rules:**");
    for (const rule of rules.slice(0, 8)) {
      lines.push(`- ${rule}`);
    }
    if (rules.length > 8) lines.push(`- _…and ${rules.length - 8} more_`);
    lines.push("");
  }

  lines.push(`Run \`/marvel-lessons ${packName}\` to read full lesson bodies.`);
  return clampMarkdown(lines.join("\n"), MAX_EXPLAIN_BYTES);
}
