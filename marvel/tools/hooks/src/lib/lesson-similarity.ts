/**
 * Lesson title similarity — the shared near-duplicate check.
 *
 * It lives in lib/ so the automated promotion path (lib/promote.ts) and the
 * manual refresh sweep (queries/refresh-pack.ts) share one definition and
 * threshold without a lib→queries layering inversion.
 */

/**
 * Jaccard-style word overlap of two titles, in [0, 1]. Undefined inputs return 0
 * so a malformed title degrades to a no-op rather than crashing the sweep. (A
 * `title`-less lesson is a FATAL corpus error, so in practice every lesson
 * carries one — this guard is defense-in-depth.)
 */
export function titleSimilarity(a: string | undefined, b: string | undefined): number {
  if (!a || !b) return 0;
  const norm = (s: string): string =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9 ]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const aw = new Set(norm(a).split(" ").filter((w) => w.length > 2));
  const bw = new Set(norm(b).split(" ").filter((w) => w.length > 2));
  if (aw.size === 0 || bw.size === 0) return 0;
  let overlap = 0;
  for (const w of aw) if (bw.has(w)) overlap++;
  return overlap / Math.max(aw.size, bw.size);
}

/**
 * Near-duplicate threshold. A looser 0.6 would flag "Chrome will not cache every
 * large image" as a duplicate of "Mobile Safari will not cache every big image"
 * — same shape, different browser, NOT a duplicate. 0.75 keeps real
 * near-duplicates and rejects the parallel-pattern false positives.
 */
export const SIMILARITY_THRESHOLD = 0.75;

/**
 * True when `title` is a near-duplicate (similarity >= threshold) of any title
 * in `existingTitles`. Used at promotion time to skip re-adding a lesson the
 * target pack already carries.
 */
export function isNearDuplicateTitle(
  title: string | undefined,
  existingTitles: Iterable<string | undefined>,
  threshold: number = SIMILARITY_THRESHOLD,
): boolean {
  if (!title) return false;
  for (const existing of existingTitles) {
    if (titleSimilarity(title, existing) >= threshold) return true;
  }
  return false;
}

export interface CrossPackDuplicate {
  similarity: number;
  a: { pack: string; title: string };
  b: { pack: string; title: string };
}

/**
 * Offline advisory: near-duplicate lesson titles across DIFFERENT packs —
 * the same rule copied into several packs, which the per-pack
 * promotion check can't catch. Returns pairs at/above the threshold,
 * highest similarity first. **Advisory only** — a cross-pack pair can be
 * intentional (a deliberately-shared convention), so this reports rather than
 * gates. Same `titleSimilarity` + threshold as that check, so the
 * notion of "duplicate" is consistent everywhere.
 */
export function crossPackDuplicates(
  packs: { name: string; titles: (string | undefined)[] }[],
  threshold: number = SIMILARITY_THRESHOLD,
): CrossPackDuplicate[] {
  const out: CrossPackDuplicate[] = [];
  for (let i = 0; i < packs.length; i++) {
    for (let j = i + 1; j < packs.length; j++) {
      for (const ta of packs[i].titles) {
        for (const tb of packs[j].titles) {
          const sim = titleSimilarity(ta, tb);
          if (sim >= threshold && ta && tb) {
            out.push({
              similarity: sim,
              a: { pack: packs[i].name, title: ta },
              b: { pack: packs[j].name, title: tb },
            });
          }
        }
      }
    }
  }
  return out.sort((x, y) => y.similarity - x.similarity);
}
