/**
 * Pack-level influence report.
 *
 *   pnpm exec tsx marvel/tools/hooks/src/scripts/marvel-influence.ts
 *
 * Read-only, descriptive view of where the injection budget goes: for each
 * pack, how many distinct recent runs injected it, what fraction of the graded
 * ones (by outcome label) were bad, and how often a pack-attributable
 * correction fired — sorted by volume, never by rate. Reads the local
 * `marvel/runs/` corpus; feeds nothing (no demotion, promotion or
 * gating). Always exits 0 on data; exits 1 only on a real error.
 *
 * The rates are correlation, not causation: relevance-scored packs fire on the
 * harder sessions, so a high bad-run rate flags where to look, not what to
 * blame. Every rate is printed with its denominator.
 */

import * as path from 'path';
import { findProjectRoot } from '../guardrails/pack-loader';
import { buildAdherenceReport, renderAdherence } from '../lib/adherence';
import {
  buildPackInfluenceRows,
  renderPackInfluence,
  buildHeededRows,
  renderHeeded,
} from '../lib/utility-ledger';

function main(): void {
  const marvelRoot = path.join(findProjectRoot(), 'marvel');
  const influence = buildPackInfluenceRows({ marvelRoot });
  // Full table (no top-N cap) for the standalone report.
  console.log(renderPackInfluence(influence, influence.length));
  console.log('');
  console.log('---');
  console.log('');
  // The injected-vs-baseline counterfactual: whether lessons help.
  console.log(renderHeeded(buildHeededRows({ marvelRoot })));
  console.log('');
  console.log('---');
  console.log('');
  // The same counterfactual at the unit the injection addressed — one edit.
  console.log(renderAdherence(buildAdherenceReport({ marvelRoot })));
}

main();
