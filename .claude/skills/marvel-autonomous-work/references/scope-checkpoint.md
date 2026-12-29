# Scope checkpoint

A branch that keeps growing is the most common way an autonomous run goes wrong. Not because large diffs are
forbidden (a genuinely large ticket produces a large PR), but because unrelated fixes accumulate quietly, and by
the time review starts, nobody can tell which lines the ticket asked for. Large PRs then churn: more findings per
round, more CI surface, more rounds, and each round is another chance to add more unrelated code.

This checkpoint catches scope nobody asked for. It is not a size cap: one track's PR at 1,000 to 1,500 authored lines
is normal. Run it when the Stop hook surfaces a `pr-size` nudge, before opening a PR whose diff holds work you can't
trace to the ticket, and after any `marvel-pr-triage` round that added substantial code.

## 1. Split the diff by origin

Read the diff and put every changed file into exactly one bucket:

- **Ticket scope**: what the originating ticket or task actually asked for.
- **Load-bearing incidental**: changes the ticket scope cannot compile, pass, or ship without: a type that had to
  widen, a caller that had to be updated, a fixture the new test needs.
- **Surplus**: everything else. Drive-by fixes, adjacent refactors, findings from review that were real but
  belong to a different concern, cleanups nobody asked for.

The first two stay. The third is the decision.

## 2. Decide on the surplus, with evidence

Surplus is not automatically wrong. Keep it in this PR only when you can say *why* in one line: it is required to
make the ticket scope correct, it is a genuine blocker, or splitting it would leave `main` broken. A different
direction is fine when evidence drove it; what is not fine is a direction nobody can reconstruct later.

If you cannot name the reason, it splits.

## 3. Split what does not survive

For each coherent group of surplus:

1. Create a sub-issue under the originating ticket (one per resulting PR), carrying the evidence for why
   the work is warranted. If the PR did not come from a ticket, create a standalone issue instead. Outside a
   `marvel-autonomous-work` run, ask first.
2. Move those commits or files to their own branch, stacked on this one if they depend on it: see
   `multi-track-orchestration.md` and `/marvel-safe-rebase`.
3. Leave the current PR with ticket scope plus load-bearing incidentals only, and note the split in its body.

## 4. Get a second opinion when the call is genuinely ambiguous

Who to ask depends on how you got here. In an autonomous-work run, seek independent advice for a concrete unresolved
scope question under the main skill's risk-based policy. When this checkpoint is reached from `watch-loop.md` step 5, the human who
just chose `split` is the decider and is already in the loop: ask them, and don't go looking for an advisor a
`marvel-pr-triage` session does not have.

Either way, ask when the boundary between ticket scope and surplus is a judgment call: a refactor that is arguably
prerequisite, or a fix whose evidence is suggestive but not conclusive. Give them the bucket assignment you already
made and ask them to challenge the ones you were unsure about.

## 5. Record the outcome

Record the bucket counts, what split off, and the sub-issue IDs wherever this run keeps its state: its task record or
program manifest when one is needed. A later round that sees the same
nudge should be able to read that this was already assessed at a lower line count, and only re-assess what has been
added since.
