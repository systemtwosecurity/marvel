/**
 * Cross-pack near-duplicate lesson advisory.
 *
 *   pnpm exec tsx marvel/tools/hooks/src/scripts/marvel-cross-pack-dupes.ts
 *
 * Offline report — scans every pack's lesson titles and prints near-duplicate
 * pairs that span DIFFERENT packs (the same rule copied around), which the
 * per-pack consolidate-on-promote can't see. Advisory only: a shared
 * convention can be legitimate, so this never exits non-zero on findings — it
 * surfaces them for a human to fold or keep. Exits 1 only on a real error.
 */

import * as fs from "fs";
import * as path from "path";
import { findProjectRoot } from "../guardrails/pack-loader";
import { crossPackDuplicates } from "../lib/lesson-similarity";

function main(): void {
  const packsDir = path.join(findProjectRoot(), "marvel", "packs");
  const packs = fs
    .readdirSync(packsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith("_") && !e.name.startsWith("."))
    .map((e) => {
      const file = path.join(packsDir, e.name, "lessons.jsonl");
      const titles: (string | undefined)[] = [];
      if (fs.existsSync(file)) {
        for (const line of fs.readFileSync(file, "utf-8").split("\n")) {
          if (!line.trim()) continue;
          try {
            titles.push((JSON.parse(line) as { title?: string }).title);
          } catch {
            /* skip malformed line */
          }
        }
      }
      return { name: e.name, titles };
    });

  const dupes = crossPackDuplicates(packs);
  if (dupes.length === 0) {
    console.log("No cross-pack near-duplicate lessons found.");
    return;
  }
  console.log(`Cross-pack near-duplicate lessons (advisory — ${dupes.length} pairs):\n`);
  for (const d of dupes) {
    console.log(`  ${d.similarity.toFixed(2)}  [${d.a.pack}] ${d.a.title}`);
    console.log(`        [${d.b.pack}] ${d.b.title}\n`);
  }
  console.log("Advisory only — a shared convention can be intentional. Fold or keep, your call.");
}

main();
