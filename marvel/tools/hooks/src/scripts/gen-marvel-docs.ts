/**
 * Regenerate the source-derived tables in marvel/MARVEL.md.
 *
 *   pnpm exec tsx marvel/tools/hooks/src/scripts/gen-marvel-docs.ts            # rewrite the marker blocks in place
 *   pnpm exec tsx .../gen-marvel-docs.ts --check  # exit 1 if any block is stale (CI uses the spec)
 *
 * The blocks are delimited by `<!-- MARVEL:GEN <name> START/END -->`. Edit the
 * SOURCE (registry.ts + HOOK_CATALOG, pack.json, SKILL.md), never the block body.
 */

import * as fs from "fs";
import { applyGeneratedBlocks, findStaleBlocks, marvelDocPath } from "../lib/docs-generator";

function main(): void {
  const check = process.argv.includes("--check");
  const docPath = marvelDocPath();
  const current = fs.readFileSync(docPath, "utf-8");

  if (check) {
    const stale = findStaleBlocks(current);
    if (stale.length > 0) {
      console.error(
        `MARVEL.md generated blocks are stale: ${stale.map((s) => s.name).join(", ")}.\n` +
          "Run `pnpm exec tsx marvel/tools/hooks/src/scripts/gen-marvel-docs.ts` after changing hooks/skills/packs.",
      );
      process.exit(1);
    }
    console.log("MARVEL.md generated blocks are up to date.");
    return;
  }

  const next = applyGeneratedBlocks(current);
  if (next === current) {
    console.log("MARVEL.md already up to date.");
    return;
  }
  fs.writeFileSync(docPath, next);
  console.log("Updated MARVEL.md generated blocks.");
}

main();
