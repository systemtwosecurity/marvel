/**
 * Reconcile-on-write report.
 *
 *   pnpm exec tsx marvel/tools/hooks/src/scripts/marvel-reconcile.ts
 *
 * Runs the deterministic promotion pipeline to get candidate lessons, then for
 * each one reconciles against the existing lessons in its target pack into a
 * typed op (ADD / UPDATE / DELETE / NOOP) via an LLM consistency check, and
 * writes a human-review REPORT.
 *
 * Default is report-only (advisory). With `--apply` (or MARVEL_RECONCILE_APPLY=1)
 * it also writes the ops into each pack's lessons.jsonl via the deterministic
 * applier, leaving the diff for a person to review.
 *
 * Needs the `claude` CLI (uses the same invocation as promotion's generalizer).
 * Without it, every candidate fails safe to ADD. Exits 1 only on a real error.
 */

import { findProjectRoot, loadAllPacks } from '../guardrails/pack-loader';
import { type Lesson } from '../guardrails/lesson';
import * as path from 'path';
import { findDomainCandidates } from '../lib/promote';
import {
  reconcileCandidate,
  llmReconcileClassifier,
  type ReconcileOp,
  type ReconcileVerdict,
} from '../lib/reconcile';
import { applyReconcileOps, type ReconcileApplyItem } from '../lib/reconcile-apply';

/** Cap LLM calls per run; the rest are reported as un-reconciled (no silent drop). */
const MAX_RECONCILE = 30;

/** Apply mode writes the typed ops into the pack files; the default is report-only. */
const APPLY = process.argv.includes('--apply') || process.env.MARVEL_RECONCILE_APPLY === '1';

async function main(): Promise<void> {
  const context = { hookType: 'reconcile-ci' as const };
  const marvelRoot = path.join(findProjectRoot(), 'marvel');

  const { candidates } = await findDomainCandidates(marvelRoot, context, {
    skipGeneralization: true,
  });
  const { packs } = await loadAllPacks();
  // Key by metadata.name — that's the field a candidate's `suggestedPack`
  // (resolveCategoryToPack) is validated against in promote.ts, not the dir name.
  const lessonsByPack = new Map(packs.map((p) => [p.metadata.name, p.lessons]));

  const toProcess = candidates.slice(0, MAX_RECONCILE);
  const deferredCandidates = candidates.slice(MAX_RECONCILE);

  const results: {
    pack: string;
    title: string;
    source?: string;
    lesson: Lesson;
    verdict: ReconcileVerdict;
  }[] = [];
  for (const c of toProcess) {
    const verdict = reconcileCandidate(
      { pack: c.suggestedPack, title: c.suggestedLesson.title, actionable: c.suggestedLesson.actionable },
      lessonsByPack.get(c.suggestedPack) ?? [],
      llmReconcileClassifier,
      context,
    );
    results.push({
      pack: c.suggestedPack,
      title: c.suggestedLesson.title,
      source: c.guidance.category,
      // Boundary cast: promote's suggestedLesson is the implicit-marvel Lesson
      // shape (run_id optional); the applier uses the pack-loader Lesson. Same
      // serialized row — the two codebase types only differ in optionality.
      lesson: c.suggestedLesson as unknown as Lesson,
      verdict,
    });
  }

  const byOp = (op: ReconcileOp) => results.filter((r) => r.verdict.op === op);
  const counts = (['ADD', 'UPDATE', 'DELETE', 'NOOP'] as ReconcileOp[])
    .map((op) => `${op}: ${byOp(op).length}`)
    .join(', ');

  console.log(`# MARVEL reconcile-on-write report\n`);
  const modeNote = APPLY
    ? 'APPLIED — the typed ops below are written to the pack files (review the diff before committing).'
    : 'ADVISORY — nothing is applied to the packs; review the non-ADD ops and apply with `/marvel-reflect`.';
  const deferredNote =
    deferredCandidates.length > 0
      ? ` ${deferredCandidates.length} candidate(s) over the per-run cap of ${MAX_RECONCILE} were NOT reconciled this run (listed below); they are not applied here and remain in the promotion pipeline for a later run or \`/marvel-reflect\`.`
      : '';
  console.log(
    `Reconciled **${results.length}** of ${candidates.length} promotion candidates against the existing corpus ` +
      `(${counts}). ${modeNote}${deferredNote}\n`,
  );

  // Lead with the ops that need a human decision (UPDATE/DELETE/NOOP); ADDs are
  // the default and listed last for completeness.
  for (const op of ['UPDATE', 'DELETE', 'NOOP', 'ADD'] as ReconcileOp[]) {
    const rows = byOp(op);
    if (rows.length === 0) continue;
    console.log(`## ${op} (${rows.length})\n`);
    for (const r of rows) {
      console.log(`- **[${r.pack}] ${r.title}**${r.source ? ` _(from ${r.source})_` : ''}`);
      if (r.verdict.target) console.log(`  - target: \`${r.verdict.target}\``);
      console.log(`  - ${r.verdict.reasoning}`);
    }
    console.log('');
  }

  if (deferredCandidates.length > 0) {
    console.log(`## Deferred — over the per-run cap (${deferredCandidates.length})\n`);
    for (const c of deferredCandidates) {
      console.log(`- **[${c.suggestedPack}] ${c.suggestedLesson.title}** — not reconciled this run.`);
    }
    console.log('');
  }

  if (APPLY) {
    const items: ReconcileApplyItem[] = results.map((r) => ({
      pack: r.pack,
      lesson: r.lesson,
      verdict: r.verdict,
    }));
    const applied = applyReconcileOps(items, marvelRoot, context);
    console.log(
      `## Applied to packs\n\nADD ${applied.added}, UPDATE ${applied.updated}, DELETE ${applied.deleted}, ` +
        `NOOP ${applied.noop}, fail-safe degrade ${applied.fallback}, skipped (unparseable file) ${applied.skipped}, ` +
        `failed write ${applied.failed}.\n\n` +
        `The per-op list above is the **reconcile-time** classification; the \`lessons.jsonl\` diff is authoritative ` +
        `for what actually landed. An UPDATE/DELETE whose target was already removed by an earlier op this run ` +
        `degrades to an append (counted in *fail-safe degrade*), so a listed UPDATE/DELETE may appear in the diff ` +
        `as an addition. Review the diff before committing it.\n`,
    );
  }
}

main().catch((err) => {
  console.error(`reconcile failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
