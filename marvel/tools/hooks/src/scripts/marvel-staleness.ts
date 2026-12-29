/**
 * Lesson staleness advisory.
 *
 *   pnpm exec tsx marvel/tools/hooks/src/scripts/marvel-staleness.ts
 *
 * Offline report — flags lessons whose decay multiplier has dropped below a threshold AND which
 * carry no `last_validated_at` (so they've been decaying from their original `timestamp` and nobody
 * has re-confirmed them). Advisory only: never deletes, never exits non-zero on findings — surfaces
 * candidates for `/marvel-validate` or `/marvel-refresh-pack`. Exits 1 only on a real error.
 */

import * as fs from 'fs';
import * as path from 'path';
import { findProjectRoot } from '../guardrails/pack-loader';
import { type Lesson } from '../guardrails/lesson';
import { decayInfo } from '../lib/decay';

/** Below this decay multiplier, an un-validated lesson is "stale" enough to flag. */
const STALE_BELOW = 0.5;

function main(): void {
  const packsDir = path.join(findProjectRoot(), 'marvel', 'packs');
  const now = Date.now();
  const stale: { pack: string; mult: number; title: string }[] = [];

  for (const e of fs.readdirSync(packsDir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith('_') || e.name.startsWith('.')) continue;
    const file = path.join(packsDir, e.name, 'lessons.jsonl');
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let lesson: Lesson;
      try {
        lesson = JSON.parse(line) as Lesson;
      } catch {
        continue;
      }
      if (lesson.last_validated_at) continue; // validated → not stale-by-neglect
      const { multiplier } = decayInfo(lesson, now);
      if (multiplier < STALE_BELOW) {
        stale.push({ pack: e.name, mult: multiplier, title: lesson.title ?? '(untitled)' });
      }
    }
  }

  if (stale.length === 0) {
    console.log('No stale, never-validated lessons found.');
    return;
  }
  stale.sort((a, b) => a.mult - b.mult);
  console.log(`Stale, never-validated lessons (advisory — ${stale.length}, decay < ${STALE_BELOW}):\n`);
  for (const s of stale) {
    console.log(`  ${(s.mult * 100).toFixed(0)}%  [${s.pack}] ${s.title.slice(0, 70)}`);
  }
  console.log('\nAdvisory only — re-confirm with `/marvel-validate` or fold/retire via `/marvel-refresh-pack`.');
}

main();
