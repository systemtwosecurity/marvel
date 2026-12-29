# Run Code Review Against Current Changes

Run comprehensive, MARVEL-aware code review against the current diff before it
goes to PR. This is the enforcement layer that checks whether generated code
actually follows MARVEL pack lessons, skill rules, and codebase patterns, and
that it isn't shipping bugs.

The goal is not to replace human review: it's to spend the human reviewer's
time on design and intent, not on catching null derefs and missing coverage.

## Usage

```
/marvel-review              # Review everything the branch adds to its base, committed or not (precision)
/marvel-review --staged     # Review only staged changes
/marvel-review --base REF   # Review against a stacked PR's parent branch
/marvel-review RANGE        # Review one git range (also --range RANGE)
/marvel-review --deep        # Recall-biased: catch every real bug (big/critical diffs)
/marvel-review --verify PR  # Cross-verify findings from an external review
/marvel-review --delta SHA  # Iterated 3-agent review of fix commits since SHA
```

**When to run it.** The review risk rule in the Stages section of `marvel-autonomous-work` decides, and a review the
user asked for is always run. That rule names the risk classes; this file does not repeat them. For every other diff
the PR review bot, if the repository has one, is the review.

`--delta` is a different pipeline: read `delta-mode.md` and follow it instead
of Phases 2–5 (Phases 0–1 still run for context). `delta-mode.md` says when a fix round needs it. Fix commits are new, unreviewed code, and
most churned review rounds were defects in the previous round's own fixes. It
runs a scripted impact manifest (`marvel/tools/review/delta-manifest.sh`:
removed-token residue, dependency-graph reach, doc mentions, skill-copy drift),
one finder and one verifier per candidate, and loops until a clean round
(cap 3). The full fleet below stays the tool for the *first* review of a
substantial diff.

`--deep` flips the verification rubric to recall-biased and adds the gap sweep.
Both also engage **automatically** for diffs >500 lines or critical paths (see
Phases 4–5), so passing `--deep` mainly forces them on smaller diffs you judge
risky. The other flags select scope.

## How the pipeline fits together

```
context → diff → [domain reviewers ∥ angle finders ∥ pack/CI compliance] (recall) → VERIFY (cull) → sweep → consolidate → present → act
```

Two ideas carry the whole design and are worth holding onto:

1. **Finders over-surface; the verifier culls.** Both finder populations are
   tuned for recall and hand up half-sure candidates. A separate, adversarial
   verifier kills the false positives. Don't make finders self-censor and don't
   skip verify: that split is why findings are trustworthy.
2. **Two complementary finder populations.** *Domain reviewers* bring
   framework/security/async expertise and MARVEL pack lessons. *Angle finders* —
   one agent per angle, running independently — bring exhaustive single-axis bug
   hunting that no generalist reviewer matches. They overlap; the verify phase
   dedups by line + mechanism.

## Reference files: read by need, not all upfront

- `reviewer-tiers.md`: where the reviewer roster comes from, the mandatory
  passes, and verification recipes. Read before Phase 2.
- `finder-angles.md`: the angle agents, one per lens. Spawn one agent each.
- `verification.md`: the cull phase (3-state, precision vs `--deep`) and the
  verifier's model and effort. Read before Phase 4.
- `presentation.md`: the two-layer output format and the dispositions. Read
  before Phase 7.
- `design-system-charter.md`: **only** when the diff touches app or shared web
  UI and the repository has a design-system reviewer.
- `delta-mode.md`: the `--delta` pipeline (manifest → single finder → verify →
  convergence loop). Read when reviewing fix rounds.

---

## Phase 0: Pre-computed context + diff

Run this first and treat its output as the review context for every later step.
It uses the same `calculatePackRelevance()`, `matchGlob()`, and `loadAllPacks()`
as the PreToolUse hook, so matching is consistent. Output includes: base branch,
changed files, matched packs with guardrails + lessons, skills to read, CI
review context files, and which review agents to spawn. It runs from source,
so a fresh worktree needs no build.

```bash
cd "$(git rev-parse --show-toplevel)" && marvel/tools/hooks/scripts/marvel review-context <invocation-args> </dev/null
```

Then gather the diff the context names. With no scope flag that is everything
the branch adds to its base, committed or not, because this stage runs before
the commit stage:

```bash
git diff "$(git merge-base origin/<BASE_BRANCH> HEAD)"
```

Read each untracked file in the changed-file list whole: `git diff` does not
show it. For `--staged`, use `git diff --cached`; for a range, `--base` or
`--delta`, diff the range the context prints as its base. Save the full diff:
it's the primary input to every reviewer.

## Phase 1: Read matched context files

Read each file the pre-computed context lists:

1. **Skills to read**: extract rules/patterns as extra review criteria.
2. **CI review context** (the CI reviewer's rule files, when the repository has
   them): extract MUST FLAG / DO NOT FLAG rules. Treat MUST FLAG the same as a pack-guardrail violation.
3. **External docs**: extra conventions to check.

## Phase 2: Spawn finders (recall)

Spawn **two populations** in parallel via the `Agent` tool: domain reviewers
and angle finders. They run concurrently and independently; do not let one
suppress another. All candidates from both flow into Phase 4.

**Model tier.** Domain reviewers (2a) carry their own `model`/`effort` in
frontmatter — a mix of `opus` and `sonnet`, and `effort` tiered per reviewer — `high` on the four deep tiers (correctness, security, architecture, gate-safety), `medium` on the rest. The model split does NOT track the effort split (review-docs is opus at medium effort), so read the frontmatter rather than inferring one from the other.

The generic `Agent` spawns below inherit nothing useful from the session's default model and effort, so set both explicitly. Tier them by what the slice actually does: **angle finders (2b) and the Phase 5 gap sweep are breadth/recall work** (one lens, exhaustively applied), so `model: sonnet`, `effort: medium`. The Phase 4 verifiers take the one setting `verification.md` states. On a large diff the model tier is the dominant cost lever;
keeping the finder/verify fleet on sonnet is what stops a 15–20-agent review
from running mostly on opus.

### 2a: Domain reviewers

Read `reviewer-tiers.md`. Spawn every reviewer the context lists under
**Always**, and each one under **Conditional** whose `select_when` matches the
diff. Each gets
the changed-file list, the full diff, the relevant pack guardrails + lessons,
and the relevant skill/CI rules. Prompt template:

```
Review the following changes for bugs in your domain.

## Changed files
<list from pre-computed context>

## Diff
<full diff or per-file diffs>

## Additional rules (MARVEL packs)
<guardrails + lessons for your domain>

## Additional rules (skills)
<skill rules for your domain>

## CI review rules
<MUST FLAG / DO NOT FLAG + verification recipes for your domain>

Recall first: surface every candidate with a concrete trigger, even
half-sure ones — a separate verifier will cull false positives. Do NOT
self-censor plausible candidates. Do NOT flag style, naming, abstraction
suggestions, or anything outside the changed hunks and their callers.

Run the three mandatory passes (contract-test, return-shape consumer audit,
regression-invariant) and return findings as ```findings JSON blocks.
```

### 2b: Angle finders (one agent per angle)

Read `finder-angles.md`. Spawn **one agent per angle** (each `model: sonnet`, `effort: medium`) — correctness A–E, the
altitude and efficiency dimensions, and the cleanup & design angles F
(reuse/dedup), G (simplification), and H (module depth / codebase-design) — each
scoped to its single lens. Independence is the point: a generalist that runs
every angle trades them off and stops hunting early; separate agents can't. If
two angles flag the same line for different reasons, both are kept: dedup is the
verifier's job. Each angle agent gets the changed-file list, the full diff, and
its one angle's definition, and returns findings as the same ` ```findings ` JSON
blocks the domain reviewers use (per `findings-schema.json`, each with a concrete
`trigger`): never unstructured prose, or verify/dedupe/presentation will
mishandle it. Return every candidate that has a concrete trigger, most severe
first: a count cap makes a finder drop real candidates before verification sees
them, and the verify phase owns volume. The cleanup & design angles (F, G, H)
emit low/medium-severity
findings labelled `cleanup:` / `design:`, never bugs.

Skip an angle only when the diff makes it vacuous (e.g. the wrapper/proxy angle
when no wrapping type changed): say so rather than spawning an empty agent.

## Phase 3: Pack + CI compliance check (in parallel with finders)

While finders run, do a direct compliance pass against the pre-computed
context: scan the diff for each pack-guardrail rule, check whether it repeats a
past lesson's mistake, and match each MUST FLAG pattern. Apply the verification
recipes in `reviewer-tiers.md` before flagging. This is a targeted anti-pattern
check, not general quality.

## Phase 4: Verify (cull false positives)

Read `verification.md` and run it. Dedup candidates, then spawn **one verifier
subagent per candidate**, at the model and effort that file states, that votes
CONFIRMED / PLAUSIBLE / REFUTED with the
line quoted. Keep CONFIRMED + PLAUSIBLE, drop REFUTED. Precision rubric by
default; the **recall-biased rubric applies on `--deep` and automatically for
diffs >500 lines or critical paths** (see `verification.md`: keep these two
files in step). Each survivor carries its verdict (CONFIRMED → HIGH confidence,
PLAUSIBLE → MEDIUM).

## Phase 5: Gap sweep (`--deep`, or large/critical diffs)

Spawn **one** fresh reviewer (`model: sonnet`, `effort: medium`) that has the
verified list and re-reads the diff and enclosing functions looking ONLY for
defects not already listed. Do not
re-derive or re-confirm anything already there: the job is gaps. Surface up to
8 new candidates, each naming a defect not on the list; run them through Phase 4
verification. If nothing new, return empty — do not pad.

## Phase 6: Consolidate

1. **Collect** every verified survivor: both the initial Phase 4 cull and the
   Phase 5 gap sweep (whose new candidates also run through Phase 4
   verification). These already include the pack/CI compliance candidates: Phase
   3 hands them to Phase 4 like any other candidate (the rubric keeps confirmed
   guardrail violations and only culls bug candidates). Collect only what passed
   verify: don't re-merge raw Phase 3 or gap-sweep output, which would resurrect
   REFUTED candidates and bypass verify.
2. **Dedupe**: merge only candidates with the same defect + location +
   *mechanism* (the rule Phase 4 already applied), recording all sources as the
   consensus signal that raises confidence. Different mechanisms at the same line
   stay separate findings: don't collapse distinct verified bugs.
3. **Classify severity** (critical / high / medium / low: see
   `presentation.md`).
4. **Sort** by severity, then file path.

## Phase 7: Present

Read `presentation.md` and render the two-layer format (summary table +
`####` detail blocks per finding), plus the Pack Compliance and Consensus tables
when non-empty.

## Phase 8: Offer actions

Every finding ends with one of the five dispositions `presentation.md` lists:
fixed, said wrong, intentional, did not matter, or ticketed. Offer:

1. **Fix all**: offer to fix every finding.
2. **Fix by severity**: match the wording to the levels actually present.
3. **Ticket**: file the finding when it is real and the fix belongs outside
   this diff.
4. **Challenge**: if the user pushes back, re-examine honestly: look for a
   guard you missed, a framework guarantee, or intentional design. Retract
   clearly if wrong. Trust is built by accuracy, not volume.
5. **Skip**: the user can dismiss a finding; record which of the dispositions
   the dismissal is.

A fix changes the tree. Run the verify stage again before the commit stage, and
see `delta-mode.md` for whether the fix needs a second review.

---

## Verify mode (`--verify`)

Cross-verifies findings from an external source (PR comments, automated tool):

```
/marvel-review --verify PR 123
```

1. Fetch the external findings.
2. For each, spawn a verifier (same 3-state rubric as Phase 4): read the code,
   vote **CONFIRMED**, **PLAUSIBLE**, or **REFUTED** — the Phase 4 verdicts
   (confirmed → act, plausible → flag with the caveat, refuted → drop as a false
   positive).
3. Present the verified findings with recommendations.

## Integration points

- **In the delivery order**: after `/marvel-verify` and before `/marvel-commit`, when the review risk rule in
  `marvel-autonomous-work` requires a local review; block PR creation if HIGH-severity findings exist.
- **Standalone**: when the user asks for a review of current work.
- **After fixing review findings (local or from a PR review bot)**: `delta-mode.md` says
  when the fix needs `/marvel-review --delta <last-reviewed-sha>`; it pairs
  with `marvel-pr-triage`'s step 8b blast-radius sweep.

## Constraints

- **Bugs need a concrete trigger**: every correctness finding names inputs/state
  → wrong output. The verify phase enforces this; don't bypass it.
- **Cleanup and module-depth are in scope; speculation is not** — surface
  reuse/dedup (a re-implemented helper is DRY-convention drift), simplification of
  complexity the diff *added*, and codebase-design opportunities — shallow
  pass-throughs, speculative single-adapter seams, missed deepenings, leaked
  invariants (angles F/G/H), as low/medium `cleanup:`/`design:` findings. A
  refactor is welcome when it passes the **deletion test** (delete it and
  complexity reappears across callers). What's out: new abstractions or seams
  justified only by taste or a hypothetical future caller (KISS/YAGNI; "one
  adapter = hypothetical seam, two = real"). Deep, codebase-wide cleanup sweeps
  still belong to `/simplify`.
- **Honest retractions**: when challenged, re-examine and retract if wrong.
- **No duplicating `/marvel-verify`**: this skill does not run tests, lint, or
  typecheck. It reviews code quality.
