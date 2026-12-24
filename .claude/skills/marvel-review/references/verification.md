# Verification Phase

This is the phase that decides whether `/marvel-review` ships false positives.
The domain reviewers (`reviewer-tiers.md`) and the finder angles
(`finder-angles.md`) deliberately **over-surface**: they're tuned for recall,
so they hand up candidates they're only half-sure of. This phase culls them
with an independent, adversarial check before anything reaches the user.

**Why a separate verifier and not self-verification.** A finder that's wrong
about a candidate tends to be wrong the same way when asked to re-check its own
work: it re-runs the reasoning that produced the false positive. An
independent agent that only sees `(diff, files, candidate)` and is asked to
*refute* has no stake in the candidate and reliably kills the plausible-looking
ones. This is the single biggest correctness lever the skill has; do not skip
it, and do not collapse it into the finders.

## Step 1: Dedup candidates

Collect every candidate from every reviewer and the pack/CI compliance check.
Merge near-duplicates: same defect + same location + same mechanism → keep the
one with the most concrete `trigger`, and record the union of which
reviewers flagged it (that overlap is the consensus signal used at
consolidation time). Different reasons at the same line are **not** duplicates:
keep both.

## Step 2: One verifier per surviving candidate

For each candidate, spawn **one** verifier subagent via the `Agent` tool with
`model: sonnet`, `effort: high`. This is the one setting for every verifier in
this skill: the full pipeline, `--verify` and `--delta` all use it, and no other
file states one. The effort is `high` because culling is the judgment the whole
design rests on: a false REFUTED deletes a real bug and no later phase recovers
it. The model is `sonnet` because there is one verifier per candidate, so the
model tier is what the phase costs. Give it only:

1. The candidate (file, line, summary, trigger).
2. The relevant diff hunk(s).
3. The relevant file(s) so it can read the enclosing function and callers.

Have it return exactly one of three verdicts, with the line quoted:

- **CONFIRMED**: it can name the inputs/state that trigger the bug and the
  resulting wrong output or crash. It quotes the offending line.
- **PLAUSIBLE**: the mechanism is real but the trigger is uncertain (depends on
  timing, environment, config, or a rare-but-reachable path). It states what
  would confirm it.
- **REFUTED**: the candidate is factually wrong (the code doesn't say that —
  quote the actual line), provably impossible (a type/constant/invariant rules
  it out — show it), already handled in this diff (cite the guard), or pure
  style with no observable effect.

Run verifiers in parallel: they're independent.

## Step 3: Apply the rubric (precision by default, recall on `--deep`)

The verdict you *keep* depends on the mode. The verdict *definitions* don't
change; what changes is how readily the verifier reaches for REFUTED.

### Default mode: precision

You're reviewing so that every finding is one a maintainer would act on. The
verifier uses the standard rubric above. **Keep CONFIRMED and PLAUSIBLE; drop
REFUTED.** A PLAUSIBLE finding still needs a real mechanism and a named (if
uncertain) trigger: "something could go wrong here" is not PLAUSIBLE, it's
noise the finder should not have surfaced.

### `--deep` mode: recall-biased

For large diffs (>500 lines), critical paths, or when the user passes `--deep`,
flip the verifier to **PLAUSIBLE-by-default**: a missed bug ships, so catching
real bugs outweighs the occasional false positive. Instruct each verifier:

> Do **not** refute a candidate for being "speculative" or "depends on runtime
> state" when the state is realistic: concurrency races; nil/undefined on a
> rare-but-reachable path (error handler, cold cache, missing optional field);
> falsy-zero treated as missing; off-by-one on a boundary the code does not
> exclude; retry storms / partial failures; a regex or allowlist that lost an
> anchor. These are PLAUSIBLE, not REFUTED.
>
> REFUTE only when it's constructible from the code: factually wrong (quote the
> line); provably impossible (show the type/constant/invariant); already handled
> in this diff (cite the guard); or pure style with no observable effect.

Keep CONFIRMED and PLAUSIBLE; drop REFUTED.

## Step 4: Carry verdicts forward

Each surviving finding carries its verdict into consolidation. Verdict maps to
the schema's `confidence` field: **CONFIRMED → HIGH**, **PLAUSIBLE → MEDIUM**.
Severity (critical/high/medium/low) is a separate axis: a CONFIRMED finding can
still be low severity, a PLAUSIBLE one can be critical. Don't conflate the two.

## What this phase does NOT do

- It does not re-run the finders or hunt for new bugs: that's the gap sweep.
- It does not run tests, lint, or typecheck: that's `/marvel-verify`.
- It does not soften pack-guardrail violations. A guardrail violation that the
  verifier confirms is present in the diff stays; the rubric culls *bug*
  candidates, not compliance findings.
