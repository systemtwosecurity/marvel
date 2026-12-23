/**
 * Promotion-candidate report.
 *
 *   pnpm exec tsx marvel/tools/hooks/src/scripts/marvel-promote.ts
 *
 * Runs the deterministic promotion pipeline (findDomainCandidates → dedup → category routing) over
 * the local guidance-archive.jsonl + any run dirs, and writes a candidate-lesson REPORT. It NEVER
 * commits to marvel/packs/. A human reviews and promotes.
 *
 * LLM generalization is skipped here (skipGeneralization) so the job is deterministic and needs no
 * API key; the report carries the raw deduped guidance for a human to generalize during review.
 */

import * as fs from 'fs';
import * as path from 'path';
import { findProjectRoot } from '../guardrails/pack-loader';
import { findDomainCandidates } from '../lib/promote';

async function main(): Promise<void> {
  const marvelRoot = path.join(findProjectRoot(), 'marvel');
  const { candidates, totalGuidance } = await findDomainCandidates(
    marvelRoot,
    { hookType: 'promote-ci' },
    { skipGeneralization: true },
  );

  const lines: string[] = [
    '# MARVEL promotion candidates',
    '',
    `Scanned **${totalGuidance}** guidance entries → **${candidates.length}** candidate lessons ` +
      `(deterministic dedup + category routing; LLM generalization skipped). Nothing here is applied ` +
      `to \`marvel/packs/\` — review and promote with \`/marvel-reflect\`, refining wording as you go.`,
    '',
  ];
  for (const c of candidates) {
    lines.push(`## \`${c.suggestedPack}\` — ${c.suggestedLesson.title}`);
    lines.push(`- confidence: ${c.confidence.toFixed(2)}`);
    lines.push(`- actionable: ${c.suggestedLesson.actionable}`);
    if (c.guidance.category) lines.push(`- source category: ${c.guidance.category}`);
    lines.push('');
  }

  const out = process.env.PROMOTE_REPORT_PATH || path.join(marvelRoot, 'promote-report.md');
  fs.writeFileSync(out, lines.join('\n'));

  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `should_run=${candidates.length > 0 ? 'true' : 'false'}\ncandidate_count=${candidates.length}\n`,
    );
  }
  console.log(`${candidates.length} candidate(s) from ${totalGuidance} guidance entries → ${out}`);
}

main().catch((err) => {
  console.error('marvel-promote failed:', err);
  process.exit(1);
});
