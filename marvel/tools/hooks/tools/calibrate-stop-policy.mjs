#!/usr/bin/env node
/* eslint-env node */
// Calibrate the Stop policy against real-run telemetry.
//
// Walks every `marvel/runs/<run-id>/policy.jsonl` under the repo and reports
// per-reason fire counts plus surface rates (post per-(runId, reason) dedup).
// The policy.jsonl entries are written by `src/hooks/stop.ts` after each Stop
// decision, so this is the authoritative log of what the policy actually did
// in practice.
//
// Output is markdown, suitable for pasting into PRs or design docs. Run from
// the repo root:
//
//   node marvel/tools/hooks/tools/calibrate-stop-policy.mjs
//
// To restrict to recent runs:
//   node marvel/tools/hooks/tools/calibrate-stop-policy.mjs --since 2026-04-01
//
// To get raw JSON instead of markdown:
//   node marvel/tools/hooks/tools/calibrate-stop-policy.mjs --json

import * as fs from 'node:fs';
import * as path from 'node:path';

const args = process.argv.slice(2);
const sinceArg = args[args.indexOf('--since') + 1];
const sinceMs = args.includes('--since') ? Date.parse(sinceArg) : 0;
const asJson = args.includes('--json');

const runsDir = path.resolve(process.cwd(), 'marvel/runs');
if (!fs.existsSync(runsDir)) {
  process.stderr.write(`No marvel/runs/ at ${runsDir} — nothing to calibrate\n`);
  process.exit(1);
}

/**
 * Collapse a reason to the label this report aggregates on.
 *
 * Some reasons carry per-occurrence identity so that per-(runId, reason) dedup
 * can tell two occurrences apart — `pr-size` embeds the branch and the crossed
 * bucket for exactly that purpose. Grouping on the raw string would give a row
 * per (branch, bucket), whose `surfaced` counts the runs that reached it rather
 * than anything comparable across the corpus, and the corpus-wide surface-rate
 * the table exists to show would be uncomputable.
 * Dedup still uses the raw reason; only the label is collapsed.
 */
function reasonLabel(reason) {
  return reason.replace(/^(pr-size):.*:(\d+)$/, '$1:$2');
}

/** @type {Map<string, {fires: number, surfaced: number}>} */
const byReason = new Map();
let totalStops = 0;
let totalNudges = 0;
let totalSilent = 0;
let runsScanned = 0;

// /goal coverage. `undefined` is the third bucket — rows written before the
// goal_active column shipped. Keeping it distinct from `false` lets us see
// when the calibration corpus has fully rolled over to the new schema.
let stopsGoalActiveTrue = 0;
let stopsGoalActiveFalse = 0;
let stopsGoalActiveUnknown = 0;

for (const runId of fs.readdirSync(runsDir)) {
  const policyFile = path.join(runsDir, runId, 'policy.jsonl');
  if (!fs.existsSync(policyFile)) continue;
  runsScanned++;

  const lines = fs.readFileSync(policyFile, 'utf8').split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = Date.parse(entry.timestamp ?? '');
    if (sinceMs && ts && ts < sinceMs) continue;

    totalStops++;
    if (entry.tier === 'nudge') totalNudges++;
    else totalSilent++;
    if (entry.goal_active === true) stopsGoalActiveTrue++;
    else if (entry.goal_active === false) stopsGoalActiveFalse++;
    else stopsGoalActiveUnknown++;

    // `surfaced_reasons` is the post-dedup user-visible subset. Pre-feature
    // rows omit it; treat absent as "all reasons surfaced" so the older
    // corpus stays comparable.
    const surfacedSet = new Set(entry.surfaced_reasons ?? entry.reasons ?? []);
    for (const reason of entry.reasons ?? []) {
      const label = reasonLabel(reason);
      const e = byReason.get(label) ?? { fires: 0, surfaced: 0 };
      e.fires++;
      if (surfacedSet.has(reason)) e.surfaced++;
      byReason.set(label, e);
    }
  }
}

const reasonRows = [...byReason.entries()]
  .map(([reason, e]) => ({
    reason,
    fires: e.fires,
    surfaced: e.surfaced,
    surfaceRate: e.fires > 0 ? e.surfaced / e.fires : 0,
  }))
  .sort((a, b) => b.fires - a.fires);

const summary = {
  runsScanned,
  totalStops,
  totalNudges,
  totalSilent,
  byReason: reasonRows,
  goalCoverage: {
    active: stopsGoalActiveTrue,
    inactive: stopsGoalActiveFalse,
    unknown: stopsGoalActiveUnknown,
  },
};

if (asJson) {
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  process.exit(0);
}

// Markdown report
const pct = (n) => `${(n * 100).toFixed(1)}%`;

const out = [];
out.push('# Stop policy calibration');
out.push('');
out.push(`Scanned **${runsScanned}** runs.`);
if (sinceMs) out.push(`Filtered to entries since **${sinceArg}**.`);
out.push('');
out.push('## Tier distribution');
out.push('');
out.push('| tier | count | share |');
out.push('|---|---:|---:|');
out.push(`| silent | ${totalSilent} | ${pct(totalSilent / Math.max(1, totalStops))} |`);
out.push(`| nudge | ${totalNudges} | ${pct(totalNudges / Math.max(1, totalStops))} |`);
out.push(`| **total stops** | **${totalStops}** | |`);
out.push('');
out.push(
  "MARVEL no longer blocks Stop — `/goal` owns completion gating. Tier distribution should be silent + nudge only.",
);
out.push('');
out.push('## /goal coverage');
out.push('');
out.push('| state | stops | share |');
out.push('|---|---:|---:|');
out.push(
  `| /goal active | ${stopsGoalActiveTrue} | ${pct(stopsGoalActiveTrue / Math.max(1, totalStops))} |`,
);
out.push(
  `| /goal inactive | ${stopsGoalActiveFalse} | ${pct(stopsGoalActiveFalse / Math.max(1, totalStops))} |`,
);
out.push(
  `| unknown (pre-feature row) | ${stopsGoalActiveUnknown} | ${pct(stopsGoalActiveUnknown / Math.max(1, totalStops))} |`,
);
out.push('');
out.push(
  'Rows without `goal_active` predate the column. Once unknown drops to ~0, the corpus has rolled over.',
);
out.push('');
out.push('## Per-reason breakdown');
out.push('');
out.push('| reason | fires | surfaced | surface-rate |');
out.push('|---|---:|---:|---:|');
for (const r of reasonRows) {
  out.push(`| \`${r.reason}\` | ${r.fires} | ${r.surfaced} | ${pct(r.surfaceRate)} |`);
}
out.push('');
out.push('## Reading the table');
out.push('');
out.push(
  '- `fires` counts how many times the evaluator raised the reason; `surfaced` counts how many of those the user actually saw post per-(runId, reason) dedup.',
);
out.push(
  '- A reason with **surface-rate near 100%** means dedup is mostly a no-op for that reason; the reason rarely fires twice per run.',
);
out.push(
  '- A reason with **surface-rate near 0%** is the friction-only pattern: it fires constantly and the user has seen it once already. Consider dropping the reason entirely.',
);
out.push('');

process.stdout.write(out.join('\n'));
