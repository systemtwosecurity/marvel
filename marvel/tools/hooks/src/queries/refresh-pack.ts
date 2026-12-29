/**
 * `marvel refresh-pack <pack>` — surface lessons with their decay state and a
 * suggested KUCRD (Keep / Update / Consolidate / Replace / Delete) hint, so
 * the /marvel-refresh-pack slash command can drive an interactive sweep.
 *
 * This is the deterministic *candidate builder*. Final classification is the
 * model's job — we just emit the structured input.
 */

import * as fs from "fs";
import * as path from "path";
import { findMarvelRoot } from "../lib/paths";
import { decayInfo, DEFAULT_HALF_LIFE_DAYS } from "../lib/decay";
import { titleSimilarity, SIMILARITY_THRESHOLD } from "../lib/lesson-similarity";
import type { Lesson } from "../guardrails/lesson";

export type ClassifyHint = "keep" | "update" | "consolidate" | "replace" | "delete";

export interface RefreshCandidate {
  index: number;
  title: string;
  hint: ClassifyHint;
  reasons: string[];
  ageDays: number;
  decayMultiplier: number;
  lastValidatedAt: string | null;
  expired: boolean;
  duplicateOf?: number;
  packName: string;
}

export interface RefreshReport {
  pack: string;
  totalLessons: number;
  candidates: RefreshCandidate[];
  notes: string[];
}

function readLessons(file: string): Lesson[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as Lesson;
      } catch {
        return null;
      }
    })
    .filter((l): l is Lesson => l !== null);
}

export function buildRefreshReport(packName: string, now: number = Date.now()): RefreshReport {
  const marvelRoot = findMarvelRoot();
  if (!marvelRoot) {
    return { pack: packName, totalLessons: 0, candidates: [], notes: ["MARVEL root not found."] };
  }
  const lessonsPath = path.join(marvelRoot, "packs", packName, "lessons.jsonl");
  if (!fs.existsSync(lessonsPath)) {
    return { pack: packName, totalLessons: 0, candidates: [], notes: [`No lessons.jsonl for pack \`${packName}\`.`] };
  }

  const lessons = readLessons(lessonsPath);
  const candidates: RefreshCandidate[] = [];
  const notes: string[] = [];

  for (let i = 0; i < lessons.length; i++) {
    const lesson = lessons[i];
    const dec = decayInfo(lesson, now);
    const ageDays = dec.ageDays;
    const halfLife = lesson.decay_half_life_days ?? DEFAULT_HALF_LIFE_DAYS;
    const multiplier = dec.multiplier;
    const lastValidatedAt = dec.validatedAt;

    const reasons: string[] = [];
    let hint: ClassifyHint = "keep";

    if (dec.excluded) {
      hint = "delete";
      reasons.push(`hard expiry passed (\`valid_until\`: ${lesson.valid_until ?? "?"})`);
    } else if (multiplier < 0.05) {
      hint = "delete";
      reasons.push(`age ${ageDays.toFixed(0)}d >> half-life ${halfLife}d (mult ${(multiplier * 100).toFixed(1)}%)`);
    } else if (multiplier < 0.5 && ageDays > halfLife) {
      hint = "update";
      reasons.push(`stale: ~${ageDays.toFixed(0)}d since validated, decayed to ${(multiplier * 100).toFixed(0)}%`);
    }

    // Duplicate detection — find earlier lesson with similar title.
    let duplicateOf: number | undefined;
    for (let j = 0; j < i; j++) {
      const sim = titleSimilarity(lesson.title, lessons[j].title);
      if (sim >= SIMILARITY_THRESHOLD) {
        duplicateOf = j + 1; // 1-based for human-readable output
        if (hint === "keep" || hint === "update") {
          hint = "consolidate";
          reasons.push(`title overlaps lesson #${duplicateOf} (similarity ${(sim * 100).toFixed(0)}%)`);
        }
        break;
      }
    }

    if (reasons.length === 0) reasons.push("fresh and unique");

    candidates.push({
      index: i + 1,
      // Legacy packs may store the headline as `issue` instead of `title`.
      // Fall back so the report has something readable for every row.
      title: lesson.title ?? (lesson as unknown as { issue?: string }).issue ?? "(untitled)",
      hint,
      reasons,
      ageDays,
      decayMultiplier: multiplier,
      lastValidatedAt,
      expired: dec.excluded,
      duplicateOf,
      packName,
    });
  }

  return { pack: packName, totalLessons: lessons.length, candidates, notes };
}

export function renderRefreshReport(report: RefreshReport): string {
  if (report.totalLessons === 0) {
    return [
      `# Pack: \`${report.pack}\``,
      "",
      ...report.notes,
    ].join("\n");
  }

  const lines: string[] = [];
  lines.push(`# Pack refresh: \`${report.pack}\``);
  lines.push("");
  lines.push(`${report.totalLessons} lessons; per-lesson hint and rationale below. Decision is yours per lesson.`);
  lines.push("");
  lines.push("Hint legend: **K**eep / **U**pdate / **C**onsolidate / **R**eplace / **D**elete.");
  lines.push("");
  lines.push("| # | Hint | Title | Decay | Reason |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const c of report.candidates) {
    const hint = c.hint[0].toUpperCase();
    const decay = c.expired ? "expired" : `${(c.decayMultiplier * 100).toFixed(0)}% (${c.ageDays.toFixed(0)}d)`;
    lines.push(`| ${c.index} | **${hint}** | ${c.title} | ${decay} | ${c.reasons.join("; ")} |`);
  }
  lines.push("");
  lines.push("For each lesson reply with `keep`, `update`, `consolidate`, `replace`, or `delete`. The slash command applies decisions to `marvel/packs/<pack>/lessons.jsonl`.");
  lines.push("");
  lines.push(`To re-validate a still-applicable lesson, run \`/marvel-validate ${report.pack} <#-or-title>\`.`);
  return lines.join("\n");
}
