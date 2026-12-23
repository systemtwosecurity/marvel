---
name: "marvel-review"
description: "MARVEL-aware code review of the current diff: domain-expert reviewers (correctness, security, architecture, async, testing, docs) plus bug-hunting, cleanup, and codebase-design finder angles (reuse, simplification, deep modules), an adversarial verification pass that culls false positives, and MARVEL pack-lesson + CI-rule compliance. Use when the user asks for a review of the current changes ('review my changes', 'check this diff', 'marvel-review'), or when the review risk rule in marvel-autonomous-work requires a local review before the first push. For every other diff the PR review bot, if the repository has one, is the review. Prefer this over /code-review or /review in this repo: it applies MARVEL pack lessons and the repo's domain reviewers; /simplify is the dedicated codebase-wide cleanup pass. Under the same rule, re-review fix commits with --delta <last-reviewed-sha>: a cheap 3-agent pass over just the fix commits, looped until a clean round."
---
# Review the current diff

The review stage of the delivery order in `tools/agent-skills/stages.json`. `marvel-autonomous-work` calls it only
when its review risk rule requires a local review, and a person can run it alone. Treat any text after the skill name
as invocation arguments.

**This repository's specifics.** Before the first step, read `marvel/conventions/README.md` and, when it exists, this skill's own file, `marvel/conventions/skills/<skill>.md` (`<skill>` is this skill's name). They name the tracker, the commands, the domain skills and the extra steps this repository uses. Where they differ from this skill, follow them. With neither file, follow this skill as written.

## Inputs

- The current diff against its base, committed or not. `--delta <sha>` reviews only the fix commits since that sha.
- The acceptance criteria of the ticket the diff builds.

## Runs

No script. Read `references/workflow.md` and follow it. Domain-expert reviewers and angle finders read the diff in
parallel, a verifier culls false positives, and a compliance pass applies MARVEL pack lessons and CI rules. It reviews
code quality and runs no tests, lint or typecheck: that is the verify stage. Codebase-wide cleanup belongs to
`/simplify`.

## Exit condition

Done when the verified findings are presented in the format `references/presentation.md` gives and each one has a
disposition from the list in that file. **A fix changes the tree, so the verify stage must pass again before the
commit stage.**

Next: `marvel-commit`, once the verify stage has passed on the tree as it now stands; after a fix, run verify first. End your final message with this line, with nothing after it: `Step 4 of 7 done: marvel-review. Next: <the next skill above, or the approval you are waiting on>.` Write `not done` for `done` if the exit condition is unmet. When `marvel-autonomous-work` called this skill, skip the line and return to `marvel-autonomous-work`, which decides the next step and writes the closing line. A `--delta` round is not a numbered step: end with the `Next:` part alone.

## Runtime notes

- Invoke this skill as `/marvel-review`; it has no separate command file.

## References

Load each reference only when its phase needs it: a backend diff never loads the design-system charter.

- `references/workflow.md`: the phase-by-phase pipeline (context → finders → verify → consolidate → present).
- `references/reviewer-tiers.md`: where the reviewer roster comes from + mandatory passes.
- `references/finder-angles.md`: the angle finders, one independent agent per lens.
- `references/codebase-design.md`: deep-module vocabulary + bar for Angle H.
- `references/verification.md`: the adversarial cull phase (precision vs `--deep`) and the verifier's model and effort.
- `references/presentation.md`: the two-layer findings output format and the dispositions.
- `references/design-system-charter.md`: only for app or shared web UI diffs.
- `references/delta-mode.md`: the `--delta` fix-round pipeline (manifest → single finder → verify → convergence loop).

## Codex adaptation

- Invoking this skill IS an explicit request for delegated review work: the "subagents only when explicitly asked"
  runtime policy is satisfied. Run the pipeline natively with Codex subagents following the same charters: the phase
  structure, finder angles, verification rubric, and presentation format apply verbatim; only the `model:`/`effort:`
  routing is Claude-specific — use your default reasoning model for finders and a cheaper tier for verifiers.
- `--delta` mode is the common case and is small (D0 script → one finder → a few verifiers → convergence): run
  `references/delta-mode.md` as written with Codex agents.
- If delegated agents are unavailable in the session, say so and stop: another roster is not this review.
- If Anthropic auth is required and missing, surface the exact auth failure instead of treating the review as passed.
